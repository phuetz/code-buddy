"""Import the exported bytes in a fresh Blender process and measure real motion."""
import argparse
import json
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from atelier import setup_render, render_angles
from rig import rest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--glb', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    args.output.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(args.glb))
    rig = next(o for o in bpy.context.scene.objects if o.type == 'ARMATURE')
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH' and any(m.type == 'ARMATURE' for m in o.modifiers)]
    assert meshes
    scene, _ = setup_render(args.output)
    edges = np.array([tuple(e.vertices) for e in meshes[0].data.edges])

    def vertices(frame):
        scene.frame_set(frame)
        bpy.context.view_layer.update()
        result = []
        for original in meshes:
            obj = original.evaluated_get(bpy.context.evaluated_depsgraph_get())
            mesh = obj.to_mesh()
            result.append(np.array([(obj.matrix_world @ v.co)[:] for v in mesh.vertices]))
            obj.to_mesh_clear()
        return np.concatenate(result)

    results = {}
    actions = list(bpy.data.actions)
    for name, peak in [('salut', 27), ('respiration', 49), ('hochement', 17)]:
        rest(rig)
        action = next(a for a in actions if a.name.endswith(name))
        rig.animation_data.action = action
        rig.animation_data.action_slot = action.slots[0]
        baseline, moved, returned = vertices(0), vertices(peak), vertices(96)
        displacement = np.linalg.norm(moved - baseline, axis=1)
        drift = np.linalg.norm(returned - baseline, axis=1)
        feet = baseline[:, 2] < .20
        length = np.linalg.norm(baseline[edges[:, 0]] - baseline[edges[:, 1]], axis=1)
        after = np.linalg.norm(moved[edges[:, 0]] - moved[edges[:, 1]], axis=1)
        strain = after[length > 1e-5] / length[length > 1e-5]
        result = dict(max_displacement_m=float(displacement.max()), return_error_m=float(drift.max()),
                      feet_displacement_m=float(displacement[feet].max()),
                      edge_stretch_p99=float(np.quantile(strain, .99)), edge_stretch_max=float(strain.max()))
        assert result['max_displacement_m'] > .0001, (name, result)
        assert result['return_error_m'] < 1e-5, (name, result)
        assert result['feet_displacement_m'] < 1e-5, (name, result)
        results[name] = result
        scene.frame_set(peak)
        render_angles(args.output, prefix=name, angles=[('face', (0, -5, .86))])
    rest(rig)
    action = next(a for a in actions if a.name.endswith('salut'))
    rig.animation_data.action = action
    rig.animation_data.action_slot = action.slots[0]
    scene.frame_set(0)
    render_angles(args.output)
    camera = scene.camera
    camera.data.ortho_scale = .44
    camera.location = (0, -5, 1.48)
    from mathutils import Vector
    camera.rotation_euler = (Vector((0, 0, 1.48)) - camera.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(args.output / 'visage-detail.png')
    bpy.ops.render.render(write_still=True)
    results['imported_skinned_meshes'] = len(meshes)
    results['imported_bones'] = len(rig.data.bones)
    (args.output / 'reimport.json').write_text(json.dumps(results, indent=2) + '\n')
    print('REIMPORTED', json.dumps(results), flush=True)


if __name__ == '__main__':
    main()
