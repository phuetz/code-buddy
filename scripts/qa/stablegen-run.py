"""Pilote StableGen sans interface: modules officiels de génération/projection/cuisson.

Les opérateurs modaux de l'extension sont remplacés par un appel séquentiel
de leurs fonctions, sur le thread principal de Blender. Aucun poids natif PBR.
"""
import argparse
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

import bpy
import bmesh

ROOT = Path(os.environ.get('LISA_STABLEGEN_ROOT', 'C:/flotte/lisa-stablegen-20261018'))
sys.stdout.reconfigure(line_buffering=True)
sys.path.insert(0, str(ROOT / 'home/blender/deps'))
sys.path.insert(0, str(ROOT / 'home/blender/scripts/addons'))


def register():
    import addon_utils
    addon_utils.enable('stablegen', default_set=True, persistent=False)
    if 'stablegen' not in bpy.context.preferences.addons:
        raise RuntimeError('StableGen non enregistré')
    prefs = bpy.context.preferences.addons['stablegen'].preferences
    prefs.output_dir = str(ROOT / 'output/stablegen')
    Path(prefs.output_dir).mkdir(parents=True, exist_ok=True)
    prefs.server_address = '127.0.0.1:8199'
    prefs.server_online = True
    return prefs


def prepare(source, name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    register()
    bpy.ops.import_scene.gltf(filepath=str(source))
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    bpy.ops.object.select_all(action='DESELECT')
    for obj in meshes:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.join()
    obj = bpy.context.object
    obj.name = 'Lisa-' + name
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    before = len(bm.verts)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=0.000001)
    bmesh.ops.dissolve_degenerate(bm, edges=list(bm.edges), dist=0.0000001)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    stats = {'vertices_before': before, 'vertices_after': len(bm.verts),
             'faces': len(bm.faces), 'boundary_edges': sum(e.is_boundary for e in bm.edges),
             'non_manifold_edges': sum(not e.is_manifold for e in bm.edges)}
    bm.to_mesh(obj.data)
    bm.free()
    if name in {'A', 'B'}:
        triangles = sum(len(p.vertices) - 2 for p in obj.data.polygons)
        if triangles > 50000:
            decimate = obj.modifiers.new('Projection mesh budget', 'DECIMATE')
            decimate.ratio = 50000 / triangles
            bpy.ops.object.modifier_apply(modifier=decimate.name)
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        stats['after_surface_reconstruction'] = {'vertices': len(bm.verts), 'faces': len(bm.faces),
            'boundary_edges': sum(e.is_boundary for e in bm.edges),
            'non_manifold_edges': sum(not e.is_manifold for e in bm.edges)}
        bm.free()
        stats['surface_input'] = str(source)
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.uv.smart_project(angle_limit=1.1519, island_margin=0.008)
        bpy.ops.object.mode_set(mode='OBJECT')
    final_stats = stats.get('after_surface_reconstruction', stats)
    if final_stats['non_manifold_edges']:
        raise RuntimeError('Surface non manifold : reconstruire avant la projection')
    obj.data.materials.clear()
    mat = bpy.data.materials.new('Neutral preparation')
    mat.use_nodes = True
    mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.5, 0.5, 0.5, 1)
    obj.data.materials.append(mat)
    for p in obj.data.polygons:
        p.use_smooth = True
    if not obj.data.uv_layers:
        obj.data.uv_layers.new(name='BakeUV')
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.uv.smart_project(angle_limit=1.1519, island_margin=0.008)
        bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.scene.render.resolution_x = 768
    bpy.context.scene.render.resolution_y = 1024
    bpy.context.scene.render.resolution_percentage = 100
    # Fournit l'orientation de face au placement automatique, sans écran 3D.
    ref = bpy.data.objects.new('Camera_0', bpy.data.cameras.new('Reference face'))
    bpy.context.scene.collection.objects.link(ref)
    ref.location = (0, -1.7, 0.025)
    ref.rotation_euler = (-ref.location).to_track_quat('-Z', 'Y').to_euler()
    ref.data.lens = 50
    bpy.context.scene.camera = ref
    # Placement automatique officiel de StableGen, sans revue interactive.
    result = bpy.ops.object.add_cameras(placement_mode='orbit_ring', num_cameras=4,
        center_type='object', purge_others=False, review_placement=False, auto_aspect='off')
    print('CAMERAS', result, flush=True)
    (ROOT / 'output' / name).mkdir(parents=True, exist_ok=True)
    (ROOT / 'output' / name / 'prepare.json').write_text(json.dumps(stats, indent=2))
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT / 'output' / name / 'prepared.blend'))
    bpy.ops.export_scene.gltf(filepath=str(ROOT / 'output' / name / 'neutral.glb'), export_format='GLB', use_selection=True)
    print('PREPARED', stats, flush=True)


def texture(name, reuse_images=False):
    bpy.ops.wm.open_mainfile(filepath=str(ROOT / 'output' / name / 'prepared.blend'))
    prefs = register()
    scene = bpy.context.scene
    scene.render.filepath = str(ROOT / 'output' / name / 'guide-temp.png')
    scene.model_architecture = 'sdxl'
    scene.generation_method = 'separate'
    scene.generation_mode = 'standard'
    scene.output_timestamp = name
    scene.auto_rescale = False
    scene.steps = 30
    scene.cfg = 5.5
    scene.sampler = 'dpmpp_2m'
    scene.scheduler = 'karras'
    scene.seed = 18102026 % 1000000
    scene.use_ipadapter = True
    scene.ipadapter_image = str(ROOT / 'input/reference.png')
    scene.ipadapter_strength = 0.85
    scene.ipadapter_start = 0.0
    scene.ipadapter_end = 1.0
    scene.sequential_ipadapter = False
    scene.use_camera_prompts = False
    scene.refine_images = False
    scene.overwrite_material = False
    scene.fallback_color = (0.12, 0.16, 0.24)
    scene.comfyui_prompt = ('Lisa, a kind adult woman, charming cozy stylized 3D character, '
        'long wavy dark brown hair, large warm brown eyes, gentle friendly smile, '
        'navy blue tailored pantsuit, ivory blouse, small gold earrings, black pumps, '
        'smooth clean hand painted surfaces, preserve reference identity and outfit, '
        'soft materials, even diffuse illumination, full body, neutral pose')
    scene.comfyui_negative_prompt = ('speckles, black spots, dirt, damaged surface, harsh shadows, '
        'wrinkles, photorealistic skin, duplicate face, extra eyes, text, logo, watermark')
    # Liste chargée depuis notre ComfyUI seulement.
    from stablegen.core.state import _cached_checkpoint_list
    _cached_checkpoint_list[:] = [('sd_xl_base_1.0.safetensors', 'SDXL base 1.0', '')]
    scene.model_name = 'sd_xl_base_1.0.safetensors'
    mapping = prefs.controlnet_model_mappings.add()
    mapping.name = 'controlnet_depth_sdxl.safetensors'
    mapping.supports_depth = True
    unit = scene.controlnet_units.add()
    unit.unit_type = 'depth'
    unit.model_name = 'controlnet_depth_sdxl.safetensors'
    unit.strength = 0.8
    unit.start_percent = 0.0
    unit.end_percent = 1.0
    from stablegen.texturing.generator import ComfyUIGenerate
    from stablegen.workflows import WorkflowManager
    from stablegen._generator_utils import upload_image_to_comfyui
    from stablegen.utils import get_file_path, get_dir_path
    from stablegen.texturing.projection import project_image
    from stablegen.texturing.rendering import prepare_baking, bake_texture
    cameras = sorted((o for o in scene.objects if o.type == 'CAMERA'), key=lambda o: o.name)
    meshes = [o for o in scene.objects if o.type == 'MESH']
    op = SimpleNamespace(_current_image=0, _cameras=cameras, _progress=0, _stage='', _error=None, _active_ws=None)
    workflow = WorkflowManager(op)
    reference = None if reuse_images else upload_image_to_comfyui(prefs.server_address, str(ROOT / 'input/reference.png'))
    for i, camera in enumerate(cameras):
        op._current_image = i
        scene.camera = camera
        path = Path(get_file_path(bpy.context, 'generated', camera_id=i, material_id=0))
        if reuse_images:
            from PIL import Image
            with Image.open(path) as image:
                image.verify()
            print('REUSE_VIEW', i, camera.name, path, flush=True)
            continue
        ComfyUIGenerate.export_depthmap(op, bpy.context, camera_id=i)
        depth = get_file_path(bpy.context, 'controlnet', subtype='depth', camera_id=i)
        info = upload_image_to_comfyui(prefs.server_address, depth)
        result = workflow.generate(bpy.context, controlnet_info={'depth': info}, ipadapter_ref_info=reference)
        if not isinstance(result, bytes):
            raise RuntimeError(str(result) + ' ' + str(op._error))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(result)
        print('GENERATED_VIEW', i, camera.name, path, flush=True)
    prepare_baking(bpy.context)
    project_image(bpy.context, meshes, 0)
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT / 'output' / name / 'projected.blend'))
    prepare_baking(bpy.context)
    bpy.context.scene.render.threads_mode = 'FIXED'
    bpy.context.scene.render.threads = 8
    for obj in meshes:
        if not bake_texture(bpy.context, obj, 2048, output_dir=get_dir_path(bpy.context, 'baked')):
            raise RuntimeError('Cuisson échouée')
        path = Path(get_dir_path(bpy.context, 'baked')) / (obj.name + '.png')
        image = bpy.data.images.load(str(path), check_existing=False)
        image.pack()
        mat = bpy.data.materials.new('SDXL projection baked')
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes['Principled BSDF']
        bsdf.inputs['Roughness'].default_value = 0.65
        tex = mat.node_tree.nodes.new('ShaderNodeTexImage')
        tex.image = image
        mat.node_tree.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
        obj.data.materials.clear()
        obj.data.materials.append(mat)
    bpy.ops.object.select_all(action='DESELECT')
    for obj in meshes:
        obj.select_set(True)
    bpy.ops.export_scene.gltf(filepath=str(ROOT / 'output' / name / ('lisa-' + name + '.glb')), export_format='GLB', use_selection=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT / 'output' / name / 'final.blend'))
    (ROOT / 'logs' / (name + '.done')).write_text('OK\n')


def shape():
    register()
    bpy.context.preferences.addons['stablegen'].preferences.server_address = '127.0.0.1:8201'
    scene = bpy.context.scene
    scene.trellis2_texture_mode = 'sdxl'
    scene.trellis2_skip_texture = True
    scene.trellis2_post_processing_enabled = False
    scene.trellis2_resolution = '1024_cascade'
    scene.trellis2_precision = 'bf16'
    scene.trellis2_attn_backend = 'flash_attn'
    scene.trellis2_seed = 18102026
    scene.trellis2_max_tokens = 32768
    scene.trellis2_bg_removal = 'skip'
    from stablegen.workflows import WorkflowManager
    op = SimpleNamespace(_error=None, _active_ws=None, _cancelled=False,
        _phase_progress=0, _detail_progress=0, _detail_stage='', _phase_stage='')
    op._update_overall = lambda: print('SHAPE_PROGRESS', op._phase_progress, op._detail_progress, op._detail_stage, flush=True)
    class ShapeWorkflow(WorkflowManager):
        def _queue_prompt(self, prompt, client_id, server_address):
            forbidden = {'Trellis2RasterizePBR', 'Trellis2ShapeToTexturedMesh', 'Trellis2TextureMesh'}
            assert not any(n.get('class_type') in forbidden for n in prompt.values())
            # LoadImage fournit 1-alpha ; GetConditioning exige alpha.
            prompt['94'] = {'class_type': 'InvertMask', 'inputs': {'mask': ['1', 1]}}
            prompt['4']['inputs']['mask'] = ['94', 0]
            (ROOT / 'output/B').mkdir(parents=True, exist_ok=True)
            (ROOT / 'output/B/workflow-submitted.json').write_text(json.dumps(prompt, indent=2))
            return super()._queue_prompt(prompt, client_id, server_address)
    manager = ShapeWorkflow(op)
    # L'extension propose un nettoyage global C:/tmp : ne toucher qu'au
    # dossier privé, laisser les caches des autres processus intacts.
    manager._cleanup_trellis2_temp_files = lambda: None
    from stablegen.utils import get_generation_dirs, ensure_dirs_exist
    ensure_dirs_exist(get_generation_dirs(bpy.context))
    result = manager.generate_trellis2(bpy.context, str(ROOT / 'input/face-rgba.png'))
    if not isinstance(result, bytes):
        raise RuntimeError(str(result) + ' ' + str(op._error))
    (ROOT / 'output/B').mkdir(parents=True, exist_ok=True)
    (ROOT / 'output/B/shape.glb').write_bytes(result)
    (ROOT / 'logs/shape.done').write_text('OK\n')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage', choices=['prepare', 'texture', 'shape'], required=True)
    parser.add_argument('--name', default='A')
    parser.add_argument('--source')
    parser.add_argument('--reuse-images', action='store_true')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    if args.stage == 'prepare':
        prepare(Path(args.source or ROOT / ('input/A-surface.glb' if args.name == 'A' else 'input/original.glb')), args.name)
    elif args.stage == 'texture':
        texture(args.name, args.reuse_images)
    else:
        shape()


if __name__ == '__main__':
    main()
