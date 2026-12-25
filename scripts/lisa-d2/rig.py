"""19-bone mobile-compatible skeleton, bounded skinning and three animation clips.
This is an automatic starting rig, always inspect the rendered deformation.
"""
import argparse
import json
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Quaternion

sys.path.insert(0, str(Path(__file__).resolve().parent))
from atelier import select, render_angles


def create_rig():
    bpy.ops.object.armature_add()
    rig = bpy.context.object
    rig.name = 'Lisa-D2-Rig'
    bpy.ops.object.mode_set(mode='EDIT')
    rig.data.edit_bones.remove(rig.data.edit_bones[0])

    def bone(name, head, tail, parent=None):
        b = rig.data.edit_bones.new(name)
        b.head, b.tail = head, tail
        if parent:
            b.parent = rig.data.edit_bones[parent]

    bone('hips', (0, -.06, .78), (0, -.06, .92))
    bone('spine', (0, -.06, .92), (0, -.04, 1.07), 'hips')
    bone('chest', (0, -.04, 1.07), (0, -.02, 1.23), 'spine')
    bone('neck', (0, -.02, 1.23), (0, -.02, 1.38), 'chest')
    bone('head', (0, -.02, 1.38), (0, -.02, 1.62), 'neck')
    for sign, side in [(1, 'L'), (-1, 'R')]:
        bone('shoulder.' + side, (0, -.03, 1.22), (sign * .135, -.035, 1.22), 'chest')
        bone('upper_arm.' + side, (sign * .135, -.035, 1.22), (sign * .18, -.07, 1.005), 'shoulder.' + side)
        bone('forearm.' + side, (sign * .18, -.07, 1.005), (sign * .212, -.09, .855), 'upper_arm.' + side)
        bone('hand.' + side, (sign * .212, -.09, .855), (sign * .22, -.09, .755), 'forearm.' + side)
        bone('thigh.' + side, (sign * .082, -.06, .80), (sign * .087, -.05, .43), 'hips')
        bone('shin.' + side, (sign * .087, -.05, .43), (sign * .087, -.04, .08), 'thigh.' + side)
        bone('foot.' + side, (sign * .087, -.04, .08), (sign * .087, -.17, .04), 'shin.' + side)
    bpy.ops.object.mode_set(mode='OBJECT')
    return rig


def skin(low, rig):
    points = np.array([v.co[:] for v in low.data.vertices])
    x, y, z = points.T
    # Sample the atlas to distinguish the long rigid hair from sleeves.
    image = next(n.image for n in low.data.materials[0].node_tree.nodes if n.type == 'TEX_IMAGE')
    bitmap = np.array(image.pixels[:], dtype='f4').reshape(image.size[1], image.size[0], 4)
    colours = np.zeros((len(points), 3))
    counts = np.zeros(len(points))
    uv = low.data.uv_layers.active.data
    for loop in low.data.loops:
        u, v = uv[loop.index].uv
        colours[loop.vertex_index] += bitmap[int(v * (image.size[1] - 1)), int(u * (image.size[0] - 1)), :3]
        counts[loop.vertex_index] += 1
    colours /= np.maximum(counts, 1)[:, None]
    r, g, b = colours.T
    hair = ((r > g * 1.16) & (r > b * 1.20) & (r < .40) & (z > 1.02)) | ((y > .065) & (z > 1.10))
    neighbours = [[] for _ in points]
    for edge in low.data.edges:
        a, b = edge.vertices
        neighbours[a].append(b)
        neighbours[b].append(a)
    seen, components = set(), []
    for index in range(len(points)):
        if index in seen:
            continue
        stack, component = [index], []
        seen.add(index)
        while stack:
            current = stack.pop()
            component.append(current)
            for other in neighbours[current]:
                if other not in seen:
                    seen.add(other)
                    stack.append(other)
        components.append(component)
    body = max(components, key=len)
    arm = np.zeros(len(points), dtype=bool)
    for component in components:
        center = points[component].mean(0)
        if component is not body and abs(center[0]) > .13 and .70 < center[2] < 1.24:
            arm[component] = True
            hair[component] = False
    bones = list(rig.data.bones)
    distances = np.zeros((len(points), len(bones)))
    for i, bone in enumerate(bones):
        head, tail = np.array(bone.head_local), np.array(bone.tail_local)
        segment = tail - head
        t = np.clip(((points - head) @ segment) / (segment @ segment), 0, 1)
        distances[:, i] = np.linalg.norm(points - (head + t[:, None] * segment), axis=1)
        is_arm = any(key in bone.name for key in ['arm.', 'hand.', 'shoulder.'])
        wrong_side = (x < 0) if bone.name.endswith('.L') else (x > 0)
        if is_arm:
            distances[~arm | wrong_side | hair, i] += 10
        else:
            distances[arm, i] += 10
        if bone.name != 'head':
            distances[(z > 1.38) | hair, i] += 10
        if any(key in bone.name for key in ['thigh.', 'shin.', 'foot.']):
            distances[(z > .91) | wrong_side, i] += 10
    weights = np.exp(-(distances - distances.min(1)[:, None]) * 65)
    weights /= weights.sum(1)[:, None]
    # Blend only the arm/body transition around the shoulder, respecting hair.
    transition = (z > 1.12) & (z < 1.27) & ~hair
    for _ in range(4):
        previous = weights.copy()
        for index in np.flatnonzero(transition):
            adjacent = [j for j in neighbours[index] if not hair[j]]
            if adjacent:
                weights[index] = .5 * previous[index] + .5 * previous[adjacent].mean(0)
    ids = np.argsort(weights, axis=1)[:, -4:]
    values = np.take_along_axis(weights, ids, axis=1)
    values /= values.sum(1)[:, None]
    for i, bone in enumerate(bones):
        group = low.vertex_groups.new(name=bone.name)
        for vertex, slot in np.argwhere(ids == i):
            if values[vertex, slot] > 1e-6:
                group.add([int(vertex)], float(values[vertex, slot]), 'REPLACE')
    low.parent = rig
    low.modifiers.new('19 os', 'ARMATURE').object = rig
    return dict(hair_vertices=int(hair.sum()), arm_vertices=int(arm.sum()),
                components=[dict(vertices=len(c), center=points[c].mean(0).tolist()) for c in components],
                max_influences=max(len(v.groups) for v in low.data.vertices),
                unweighted_vertices=sum(not v.groups for v in low.data.vertices))


def rotate(rig, name, axis, angle):
    bone = rig.pose.bones[name]
    basis = bone.bone.matrix_local.to_quaternion()
    bone.rotation_mode = 'QUATERNION'
    bone.rotation_quaternion = basis.inverted() @ Quaternion(axis, angle) @ basis


def rest(rig):
    for bone in rig.pose.bones:
        bone.rotation_mode = 'QUATERNION'
        bone.rotation_quaternion = (1, 0, 0, 0)
        bone.scale = (1, 1, 1)
        bone.location = (0, 0, 0)


def animate(rig):
    scene = bpy.context.scene
    scene.frame_start, scene.frame_end, scene.render.fps = 1, 97, 24
    rig.animation_data_create()
    actions = []
    for name in ['salut', 'respiration', 'hochement']:
        rest(rig)
        rig.animation_data.action = None
        if name == 'salut':
            # Hand stays beside the head, inside the existing portrait viewer.
            for frame, arm, elbow, hand in [(1, 0, 0, 0), (19, -2.50, -.50, 0),
                (27, -2.50, -.50, .25), (35, -2.50, -.50, -.25), (43, -2.50, -.50, .25),
                (51, -2.50, -.50, -.25), (61, -2.50, -.50, 0), (81, 0, 0, 0), (97, 0, 0, 0)]:
                for bone, angle in [('upper_arm.L', arm), ('forearm.L', elbow), ('hand.L', hand)]:
                    rotate(rig, bone, (0, 1, 0), angle)
                    rig.pose.bones[bone].keyframe_insert(data_path='rotation_quaternion', frame=frame)
        elif name == 'respiration':
            for frame in range(1, 98, 4):
                breath = (1 - math.cos((frame - 1) / 96 * 2 * math.pi)) / 2
                bone = rig.pose.bones['chest']
                bone.scale = (1 + .006 * breath, 1 + .009 * breath, 1 + .006 * breath)
                bone.keyframe_insert(data_path='scale', frame=frame)
        else:
            for frame, angle in [(1, 0), (17, .12), (29, -.055), (41, .10), (57, 0), (97, 0)]:
                rotate(rig, 'head', (1, 0, 0), angle)
                rig.pose.bones['head'].keyframe_insert(data_path='rotation_quaternion', frame=frame)
        action = rig.animation_data.action
        action.name = name
        action.use_fake_user = True
        actions.append(action)
    rest(rig)
    rig.animation_data.action = actions[0]
    return actions


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--blend', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--skip-previews', action='store_true')
    parser.add_argument('--existing-rig', action='store_true', help='Reuse the saved mesh/skin, rebuilding only animation actions')
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    args.output.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.open_mainfile(filepath=str(args.blend))
    low = bpy.data.objects['Lisa-D2']
    if args.existing_rig:
        rig = next(o for o in bpy.context.scene.objects if o.type == 'ARMATURE')
        rig.animation_data_clear()
        for action in list(bpy.data.actions):
            bpy.data.actions.remove(action)
        rest(rig)
        report = dict(reused_skin=True, max_influences=max(len(v.groups) for v in low.data.vertices),
                      unweighted_vertices=sum(not v.groups for v in low.data.vertices))
    else:
        rig = create_rig()
        report = skin(low, rig)
    report['bones'] = [b.name for b in rig.data.bones]
    actions = animate(rig)
    scene = bpy.context.scene
    scene.frame_set(1)
    select([low, rig], rig)
    output = args.output / 'lisa-d2-candidat.glb'
    bpy.ops.export_scene.gltf(filepath=str(output), export_format='GLB', use_selection=True,
        export_image_format='JPEG', export_jpeg_quality=94, export_animations=True,
        export_animation_mode='ACTIONS', export_force_sampling=True, export_frame_range=True,
        export_anim_slide_to_zero=True,
        export_yup=True, export_extras=False)
    # Keep greeting first for the existing mobile viewer (animations[0]).
    import struct
    data = output.read_bytes()
    length = struct.unpack_from('<I', data, 12)[0]
    gltf = json.loads(data[20:20 + length])
    gltf['animations'].sort(key=lambda action: ['salut', 'respiration', 'hochement'].index(action['name']))
    document = json.dumps(gltf, separators=(',', ':')).encode()
    document += b' ' * (-len(document) % 4)
    binary_chunk = data[20 + length:]
    output.write_bytes(struct.pack('<III', 0x46546c67, 2, 20 + len(document) + len(binary_chunk))
        + struct.pack('<II', len(document), 0x4e4f534a) + document + binary_chunk)
    report['output_bytes'] = output.stat().st_size
    report['animations'] = [a['name'] for a in gltf['animations']]
    assert len(gltf['skins'][0]['joints']) == 19
    assert len(gltf['images']) == 1
    assert report['output_bytes'] < 3_000_000
    assert report['unweighted_vertices'] == 0
    bpy.ops.wm.save_as_mainfile(filepath=str(args.output / 'lisa-d2-atelier.blend'))
    for action in ([] if args.skip_previews else actions):
        rest(rig)
        rig.animation_data.action = action
        rig.animation_data.action_slot = action.slots[0]
        for frame in ([1, 27, 35, 81] if action.name == 'salut' else [1, 49, 97]):
            scene.frame_set(frame)
            render_angles(args.output, prefix=f'{action.name}-{frame:03}', angles=[('face', (0, -5, .86))])
    (args.output / 'rig.json').write_text(json.dumps(report, indent=2) + '\n')
    print('RIG', json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
