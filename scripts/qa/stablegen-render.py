"""Blender headless: quatre rendus comparables du GLB réellement réimporté."""
import argparse
import json
import math
from pathlib import Path
import sys

import bpy
from mathutils import Matrix, Vector


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--glb', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.glb)
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    corners = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
    low = Vector(tuple(min(p[i] for p in corners) for i in range(3)))
    high = Vector(tuple(max(p[i] for p in corners) for i in range(3)))
    center = (low + high) * 0.5
    scale = 2.0 / (high.z - low.z)
    transform = Matrix.Translation((0, 0, 1)) @ Matrix.Scale(scale, 4) @ Matrix.Translation(-center)
    for obj in meshes:
        obj.matrix_world = transform @ obj.matrix_world
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 48
    scene.cycles.use_denoising = True
    scene.cycles.device = 'CPU'
    scene.render.threads_mode = 'FIXED'
    scene.render.threads = 8
    scene.render.resolution_x = 768
    scene.render.resolution_y = 1024
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.render.film_transparent = True
    scene.view_settings.view_transform = 'Standard'
    scene.view_settings.look = 'Medium High Contrast'
    scene.view_settings.exposure = 0
    scene.view_settings.gamma = 1
    scene.world = bpy.data.worlds.new('Common world')
    scene.world.use_nodes = True
    scene.world.node_tree.nodes['Background'].inputs[0].default_value = (0.78, 0.83, 1, 1)
    scene.world.node_tree.nodes['Background'].inputs[1].default_value = 0.6
    target = Vector((0, 0, 1))
    light_spec = [((-3, -4, 5), 450, (1, 0.83, 0.68), 4), ((3, -2, 3), 250, (0.83, 0.9, 1), 4), ((1, 3, 4), 350, (1, 0.9, 0.78), 3)]
    for i, (pos, power, color, size) in enumerate(light_spec):
        light = bpy.data.lights.new('Common area ' + str(i), 'AREA')
        light.energy, light.color, light.size = power, color, size
        obj = bpy.data.objects.new(light.name, light)
        scene.collection.objects.link(obj)
        obj.location = pos
        obj.rotation_euler = (target - obj.location).to_track_quat('-Z', 'Y').to_euler()
    camera = bpy.data.objects.new('Common camera', bpy.data.cameras.new('Common camera'))
    scene.collection.objects.link(camera)
    scene.camera = camera
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 2.22
    views = [('face', 0), ('trois-quarts', 45), ('profil', 90), ('dos', 180)]
    for name, angle in views:
        a = math.radians(angle)
        camera.location = (6 * math.sin(a), -6 * math.cos(a), 1.15)
        camera.rotation_euler = (target - camera.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(out / (name + '.png'))
        bpy.ops.render.render(write_still=True)
    data = {'source': args.glb, 'bounds': [list(low), list(high)], 'scale': scale,
            'vertices': sum(len(o.data.vertices) for o in meshes),
            'triangles': sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in meshes),
            'resolution': [768, 1024], 'ortho_scale': 2.22, 'lights': light_spec,
            'engine': 'CYCLES CPU', 'samples': 48, 'views': views,
            'view_transform': scene.view_settings.view_transform, 'look': scene.view_settings.look}
    (out / 'render.json').write_text(json.dumps(data, indent=2))


if __name__ == '__main__':
    main()
