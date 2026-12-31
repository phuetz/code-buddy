"""Independent binary contract checks on the actual exported mobile GLB."""
import argparse
import hashlib
import io
import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image


def check(path):
    data = path.read_bytes()
    magic, version, total = struct.unpack_from('<III', data)
    assert (magic, version, total) == (0x46546c67, 2, len(data))
    size, kind = struct.unpack_from('<II', data, 12)
    assert kind == 0x4e4f534a
    gltf = json.loads(data[20:20 + size])
    binary_size, binary_kind = struct.unpack_from('<II', data, 20 + size)
    binary = data[28 + size:]
    assert binary_kind == 0x004e4942 and len(binary) == binary_size

    def accessor(index):
        a = gltf['accessors'][index]
        v = gltf['bufferViews'][a['bufferView']]
        dtype = np.dtype({5126: '<f4', 5125: '<u4', 5123: '<u2', 5121: 'u1'}[a['componentType']])
        width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
        array = np.ndarray((a['count'], width), dtype=dtype, buffer=binary,
                           offset=v.get('byteOffset', 0) + a.get('byteOffset', 0),
                           strides=(v.get('byteStride', dtype.itemsize * width), dtype.itemsize))
        if a.get('normalized'):
            array = array / np.iinfo(dtype).max
        return array

    assert len(data) < 3_000_000
    assert len(gltf['skins']) == 1
    skin = gltf['skins'][0]
    assert len(skin['joints']) == 19
    expected = ['hips', 'spine', 'chest', 'neck', 'head'] + [f'{bone}.{side}' for side in ['L', 'R']
        for bone in ['shoulder', 'upper_arm', 'forearm', 'hand', 'thigh', 'shin', 'foot']]
    assert set(gltf['nodes'][i]['name'] for i in skin['joints']) == set(expected)
    assert [a['name'] for a in gltf['animations']] == ['salut', 'respiration', 'hochement']
    assert len(gltf['images']) == len(gltf['textures']) == len(gltf['materials']) == 1
    for item in gltf['buffers'] + gltf['images']:
        assert 'uri' not in item
    assert not gltf.get('extensionsRequired'), 'Decoder dependency not expected'
    image_spec = gltf['images'][0]
    view = gltf['bufferViews'][image_spec['bufferView']]
    image = Image.open(io.BytesIO(binary[view.get('byteOffset', 0):view.get('byteOffset', 0) + view['byteLength']]))
    assert image.size == (2048, 2048)
    positions, opposed, triangles, weight_error = [], 0, 0, 0
    for mesh in gltf['meshes']:
        for primitive in mesh['primitives']:
            attributes = primitive['attributes']
            p = accessor(attributes['POSITION'])
            n = accessor(attributes['NORMAL'])
            faces = accessor(primitive['indices']).reshape(-1, 3)
            weights = accessor(attributes['WEIGHTS_0'])
            joints = accessor(attributes['JOINTS_0'])
            assert np.isfinite(p).all() and np.isfinite(weights).all()
            assert int(joints.max()) < 19 and weights.shape[1] == 4
            error = float(abs(weights.sum(1) - 1).max())
            assert error < 1e-5 and weights.min() >= 0
            weight_error = max(weight_error, error)
            cross = np.cross(p[faces[:, 1]] - p[faces[:, 0]], p[faces[:, 2]] - p[faces[:, 0]])
            opposed += int(((cross * n[faces].sum(1)).sum(1) < -1e-10).sum())
            triangles += len(faces)
            positions.append(p)
    bounds = np.concatenate(positions)
    assert opposed == 0, f'{opposed} triangles oppose their smooth normals'
    lo, hi = bounds.min(0), bounds.max(0)
    assert abs(float(hi[1] - lo[1]) - 1.65) < 1e-5
    assert abs(float(lo[1])) < 1e-5
    assert max(abs((hi[[0, 2]] + lo[[0, 2]]) / 2)) < 1e-5
    durations = {}
    for animation in gltf['animations']:
        lengths = [float(accessor(sampler['input']).max()) for sampler in animation['samplers']]
        durations[animation['name']] = max(lengths)
        assert abs(durations[animation['name']] - 4) < 1e-5
        for sampler in animation['samplers']:
            values = accessor(sampler['output'])
            assert np.isfinite(values).all()
            assert np.max(abs(values[-1] - values[0])) < 1e-5
    # A few very sharp smooth normals may oppose individual triangles; report
    # them rather than silently equating a valid skin/container with perfection.
    return dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), triangles=triangles,
                bones=19, clips=durations, texture=list(image.size), texture_format=image.format,
                min=lo.tolist(), max=hi.tolist(), max_weight_error=weight_error,
                opposed_smooth_normals=opposed, external_resources=0, required_decoders=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('glb', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = check(args.glb)
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result), flush=True)
