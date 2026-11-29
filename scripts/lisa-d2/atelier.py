"""Blender CPU atelier: reconstruct -> QuadriFlow -> original colour transfer.
Run with --python-exit-code 1; no GPU and no display are used.
"""
import argparse
import json
import math
import sys
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import barycentric_transform


def select(objects, active=None):
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = active or objects[0]


def normals(mesh):
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=1e-5)
    bmesh.ops.dissolve_degenerate(bm, edges=list(bm.edges), dist=1e-5)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    report = dict(vertices=len(bm.verts), faces=len(bm.faces),
                  non_manifold_edges=sum(not e.is_manifold for e in bm.edges),
                  non_manifold_vertices=sum(not v.is_manifold for v in bm.verts),
                  inconsistent_edges=sum(not e.is_contiguous for e in bm.edges if e.is_manifold),
                  null_faces=sum(f.calc_area() < 1e-12 for f in bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    for face in mesh.polygons:
        face.use_smooth = True
    return report


def setup_render(output, resolution=720):
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = 6
    scene.render.resolution_x = resolution
    scene.render.resolution_y = int(resolution * 1.35)
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.fps = 24
    scene.view_settings.view_transform = 'AgX'
    scene.world = bpy.data.worlds.new('Fond crème')
    scene.world.use_nodes = True
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value = (.72, .68, .60, 1)
    scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value = .65
    for name, location, energy, size, colour in [
        ('Clé', (-3, -4, 4), 320, 4, (1, .88, .78)),
        ('Remplissage', (3, -2, 3), 240, 3, (.86, .92, 1)),
        ('Dos', (0, 3, 4), 380, 3, (1, .90, .77))]:
        data = bpy.data.lights.new(name, 'AREA')
        data.energy, data.size, data.color = energy, size, colour
        obj = bpy.data.objects.new(name, data)
        scene.collection.objects.link(obj)
        obj.location = location
        obj.rotation_euler = (Vector((0, 0, .9)) - obj.location).to_track_quat('-Z', 'Y').to_euler()
    data = bpy.data.cameras.new('Contrôle')
    camera = bpy.data.objects.new('Contrôle', data)
    scene.collection.objects.link(camera)
    scene.camera = camera
    data.type = 'ORTHO'
    data.ortho_scale = 1.91
    return scene, camera


def render_angles(output, prefix='final', angles=None):
    scene = bpy.context.scene
    camera = scene.camera
    for name, location in angles or [('face', (0, -5, .86)), ('trois-quarts', (3, -5, .95)),
                                    ('profil', (5, 0, .86)), ('dos', (0, 5, .86))]:
        camera.location = location
        camera.rotation_euler = (Vector((0, 0, .825)) - camera.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(output / (prefix + '-' + name + '.png'))
        bpy.ops.render.render(write_still=True)


def fill_misses(high, low, image):
    """Salon method: nearest original surface colour for black bake ray misses."""
    size = image.size[0]
    pixels = np.array(image.pixels[:], dtype='f4').reshape(size, size, 4)
    dark = pixels[:, :, :3].max(2) < .025
    points = [v.co.copy() for v in high.data.vertices]
    tree = BVHTree.FromPolygons(points, [list(p.vertices) for p in high.data.polygons], all_triangles=True)
    src_uv = high.data.uv_layers.active.data
    dst_uv = low.data.uv_layers.active.data
    texture = next(n.image for n in high.data.materials[0].node_tree.nodes if n.type == 'TEX_IMAGE')
    bitmap = np.array(texture.pixels[:], dtype='f4').reshape(texture.size[1], texture.size[0], 4)
    filled = 0
    low.data.calc_loop_triangles()
    for face in low.data.loop_triangles:
        uv = np.array([dst_uv[i].uv[:] for i in face.loops]) * size
        lo = np.maximum(np.floor(uv.min(0)).astype(int), 0)
        hi = np.minimum(np.ceil(uv.max(0)).astype(int), size - 1)
        if np.any(lo > hi):
            continue
        ys, xs = np.nonzero(dark[lo[1]:hi[1] + 1, lo[0]:hi[0] + 1])
        xs += lo[0]
        ys += lo[1]
        matrix = np.column_stack((uv[0] - uv[2], uv[1] - uv[2]))
        if not len(xs) or abs(np.linalg.det(matrix)) < 1e-8:
            continue
        weights = (np.column_stack((xs + .5, ys + .5)) - uv[2]) @ np.linalg.inv(matrix).T
        keep = (weights[:, 0] >= 0) & (weights[:, 1] >= 0) & (weights.sum(1) <= 1)
        world = [low.data.vertices[v].co for v in face.vertices]
        for x, y, w in zip(xs[keep], ys[keep], weights[keep]):
            position = world[0] * float(w[0]) + world[1] * float(w[1]) + world[2] * float(1 - w.sum())
            hit, _, index, _ = tree.find_nearest(position)
            if index is None:
                continue
            original = high.data.polygons[index]
            coords = [Vector((*src_uv[i].uv, 0)) for i in original.loop_indices]
            tex_uv = barycentric_transform(hit, *(points[v] for v in original.vertices), *coords)
            sx, sy = int((tex_uv.x % 1) * (texture.size[0] - 1)), int((tex_uv.y % 1) * (texture.size[1] - 1))
            pixels[y, x, :3] = bitmap[sy, sx, :3]
            dark[y, x] = False
            filled += 1
    image.pixels.foreach_set(pixels.ravel())
    image.update()
    return filled


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--prepared', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--quads', type=int, default=12000)
    parser.add_argument('--texture', type=int, default=2048)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    args.output.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(args.prepared / 'source-fixed.glb'))
    high = next(o for o in bpy.context.scene.objects if o.type == 'MESH')
    select([high])
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    points = np.array([v.co[:] for v in high.data.vertices])
    lo, hi = points.min(0), points.max(0)
    offset = Vector(((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]))
    factor = 1.65 / (hi[2] - lo[2])
    for vertex in high.data.vertices:
        vertex.co = (vertex.co - offset) * factor
    high.name = 'Source couleur D2'
    high.data.update()
    data = np.load(args.prepared / 'surface.npz')
    mesh = bpy.data.meshes.new('Lisa D2 retopologie')
    mesh.from_pydata(data['vertices'].tolist(), [], data['faces'].tolist())
    mesh.update()
    low = bpy.data.objects.new('Lisa-D2', mesh)
    bpy.context.collection.objects.link(low)
    select([low])
    # Remesh each closed anatomical volume separately. Welding all pieces at
    # once merges their touching caps and recreates non-manifold scan bridges.
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.mesh.separate(type='LOOSE')
    bpy.ops.object.mode_set(mode='OBJECT')
    parts = [o for o in bpy.context.selected_objects if o.type == 'MESH']
    total = sum(len(o.data.polygons) for o in parts)
    report = {'reconstruction_parts': []}
    retained = []
    for part in parts:
        if len(part.data.polygons) < 1000:
            bpy.data.objects.remove(part, do_unlink=True)
            continue
        select([part])
        before = normals(part.data)
        report['reconstruction_parts'].append(before)
        (args.output / 'topology.json').write_text(json.dumps(report, indent=2) + '\n')
        for vertex in part.data.vertices:
            vertex.co *= 100
        part.data.update()
        result = bpy.ops.object.quadriflow_remesh(target_faces=max(256, round(args.quads * len(part.data.polygons) / total)), seed=17,
            use_preserve_sharp=False, use_preserve_boundary=True, preserve_attributes=False, smooth_normals=True)
        if result != {'FINISHED'}:
            raise RuntimeError('QuadriFlow: ' + str(result) + ' ' + str(before))
        for vertex in part.data.vertices:
            vertex.co /= 100
        part.data.update()
        normals(part.data)
        bm = bmesh.new()
        bm.from_mesh(part.data)
        boundary = [e for e in bm.edges if e.is_boundary]
        if boundary:
            bmesh.ops.holes_fill(bm, edges=boundary, sides=16)
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(part.data)
        bm.free()
        part.data.update()
        retained.append(part)
    select(retained)
    bpy.ops.object.join()
    low = bpy.context.object
    low.name = 'Lisa-D2'
    mesh = low.data
    # Exact contractual height and base, also after smoothing/retopology.
    points = np.array([v.co[:] for v in mesh.vertices])
    lo, hi = points.min(0), points.max(0)
    offset = Vector(((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]))
    factor = 1.65 / (hi[2] - lo[2])
    for vertex in mesh.vertices:
        vertex.co = (vertex.co - offset) * factor
    # The caps remain separate; never weld between anatomical pieces here.
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    report['retopology'] = dict(vertices=len(bm.verts), faces=len(bm.faces),
        non_manifold_edges=sum(not e.is_manifold for e in bm.edges), null_faces=sum(f.calc_area() < 1e-12 for f in bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    for face in mesh.polygons:
        face.use_smooth = True
    report['quads'] = sum(len(f.vertices) == 4 for f in mesh.polygons)
    if report['retopology']['non_manifold_edges'] or report['retopology']['null_faces']:
        raise RuntimeError('Invalid retopology: ' + str(report))
    triangulate = low.modifiers.new('Triangulation contrôlée', 'TRIANGULATE')
    bpy.ops.object.modifier_apply(modifier=triangulate.name)
    mesh = low.data
    mesh.update()
    corner_normals = [n.vector.copy() for n in mesh.corner_normals]
    for face in mesh.polygons:
        if any(face.normal.dot(corner_normals[i]) <= .05 for i in face.loop_indices):
            for i in face.loop_indices:
                corner_normals[i] = face.normal.copy()
    mesh.normals_split_custom_set(corner_normals)
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=1.15192, island_margin=.008)
    bpy.ops.object.mode_set(mode='OBJECT')
    image = bpy.data.images.new('Lisa-D2-albedo', width=args.texture, height=args.texture, alpha=False)
    mat = bpy.data.materials.new('Lisa D2 mate')
    mat.use_nodes = True
    mesh.materials.append(mat)
    tex = mat.node_tree.nodes.new('ShaderNodeTexImage')
    tex.image = image
    mat.node_tree.nodes.active = tex
    shader = mat.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Metallic'].default_value = 0
    shader.inputs['Roughness'].default_value = .72
    # EMIT transfer ignores normals/lighting baked in the broken scan shader.
    for material in high.data.materials:
        nodes = material.node_tree
        bsdf = next(n for n in nodes.nodes if n.type == 'BSDF_PRINCIPLED')
        emission = nodes.nodes.new('ShaderNodeEmission')
        nodes.links.new(bsdf.inputs['Base Color'].links[0].from_socket, emission.inputs['Color'])
        nodes.links.new(emission.outputs[0], next(n for n in nodes.nodes if n.type == 'OUTPUT_MATERIAL').inputs['Surface'])
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 1
    select([high, low], low)
    bpy.ops.object.bake(type='EMIT', use_selected_to_active=True, cage_extrusion=.018, max_ray_distance=.05, margin=12)
    report['filled_ray_misses'] = fill_misses(high, low, image)
    mat.node_tree.links.new(tex.outputs['Color'], shader.inputs['Base Color'])
    image.filepath_raw = str(args.output / 'lisa-d2-albedo.png')
    image.file_format = 'PNG'
    image.save()
    image.pack()
    high.hide_render = True
    high.hide_set(True)
    select([low])
    setup_render(args.output)
    (args.output / 'topology.json').write_text(json.dumps(report, indent=2) + '\n')
    bpy.ops.wm.save_as_mainfile(filepath=str(args.output / 'nettoyage.blend'))
    render_angles(args.output)
    print('CLEANED', json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
