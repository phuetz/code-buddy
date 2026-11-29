"""CPU transfer: original B container/geometry, orientation-filtered A textures.

No mesh processing or transform is applied. Colour is filtered in linear light;
material channels remain linear. Missing texels copy an actual nearest seed
(exact Euclidean distance transform, the CPU counterpart of jump flooding).
"""
import argparse
import copy
import hashlib
import io
import json
import struct
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt
from scipy.spatial import cKDTree
import trimesh


def read_glb(path):
    raw = Path(path).read_bytes()
    magic, version, total = struct.unpack_from('<4sII', raw)
    if (magic, version, total) != (b'glTF', 2, len(raw)):
        raise ValueError('Invalid GLB')
    length, kind = struct.unpack_from('<I4s', raw, 12)
    if kind != b'JSON':
        raise ValueError('JSON chunk required')
    data = json.loads(raw[20:20 + length])
    offset = 20 + length
    length, kind = struct.unpack_from('<I4s', raw, offset)
    if kind != b'BIN\0':
        raise ValueError('Embedded BIN required')
    return data, raw[offset + 8:offset + 8 + length]


def write_glb(path, data, binary):
    header = json.dumps(data, separators=(',', ':')).encode()
    header += b' ' * (-len(header) % 4)
    binary += b'\0' * (-len(binary) % 4)
    Path(path).write_bytes(struct.pack('<4sII', b'glTF', 2, 28 + len(header) + len(binary))
                          + struct.pack('<I4s', len(header), b'JSON') + header
                          + struct.pack('<I4s', len(binary), b'BIN\0') + binary)


def replace_images(source, output, images):
    data, binary = read_glb(source)
    original = copy.deepcopy(data)
    for slot, image in images.items():
        stream = io.BytesIO()
        Image.fromarray(image).save(stream, format='PNG')
        payload = stream.getvalue()
        binary += b'\0' * (-len(binary) % 4)
        view = len(data['bufferViews'])
        data['bufferViews'].append(dict(buffer=0, byteOffset=len(binary), byteLength=len(payload)))
        binary += payload
        data['images'][slot] = dict(bufferView=view, mimeType='image/png')
    data['buffers'][0]['byteLength'] = len(binary)
    data['asset'].setdefault('extras', {}).update(vendable=False, usage='essai interne',
        variante='hybride B geometrie + A couleurs', nvdiffrast=True)
    # Only image payloads and provenance change: preserve every geometric accessor.
    for key in ['meshes', 'nodes', 'accessors', 'scenes', 'materials']:
        assert data.get(key) == original.get(key), key
    write_glb(output, data, binary)
    _, exported = read_glb(output)
    _, before = read_glb(source)
    assert exported[:len(before)] == before
    return {'original_bin_sha256': hashlib.sha256(before).hexdigest(),
            'original_bin_prefix_identical': True,
            'geometry_accessors_unchanged': True}


def one_mesh(path):
    scene = trimesh.load(path, force='scene', process=False)
    if len(scene.geometry) != 1:
        raise ValueError('Exactly one mesh is required')
    # These source GLBs have identity scene transforms; fail if that changes.
    for node in scene.graph.nodes_geometry:
        matrix, _ = scene.graph[node]
        if not np.allclose(matrix, np.eye(4)):
            raise ValueError('Nonidentity scene transform requires explicit handling')
    return next(iter(scene.geometry.values()))


def srgb_decode(x):
    return np.where(x <= .04045, x / 12.92, ((x + .055) / 1.055) ** 2.4)


def srgb_encode(x):
    return np.where(x <= .0031308, 12.92 * x, 1.055 * np.maximum(x, 0) ** (1 / 2.4) - .055)


def bilinear(image, uv, color=False):
    values = np.asarray(image)
    predecoded = values.dtype.kind == 'f'
    if not predecoded:
        values = values.astype(np.float32) / 255
    if values.ndim == 2:
        values = values[..., None]
    if color and not predecoded:
        values = values.copy()
        values[..., :3] = srgb_decode(values[..., :3])
    h, w = values.shape[:2]
    xy = np.column_stack((uv[:, 0] * w - .5, (1 - uv[:, 1]) * h - .5))
    xy = np.clip(xy, [0, 0], [w - 1, h - 1])
    lo = np.floor(xy).astype(int)
    hi = np.minimum(lo + 1, [w - 1, h - 1])
    f = xy - lo
    result = ((values[lo[:, 1], lo[:, 0]] * (1 - f[:, 0, None])
               + values[lo[:, 1], hi[:, 0]] * f[:, 0, None]) * (1 - f[:, 1, None])
              + (values[hi[:, 1], lo[:, 0]] * (1 - f[:, 0, None])
                 + values[hi[:, 1], hi[:, 0]] * f[:, 0, None]) * f[:, 1, None])
    if color:
        result[..., :3] = srgb_encode(result[..., :3])
    return np.clip(np.rint(result * 255), 0, 255).astype(np.uint8)


def rasterize(mesh, size):
    """Texel centres, B UVs unchanged; y=0 is the PNG's top row."""
    positions = np.zeros((size, size, 3), dtype=np.float32)
    normals = np.zeros_like(positions)
    covered = np.zeros((size, size), dtype=bool)
    faces = np.asarray(mesh.faces)
    vertices = np.asarray(mesh.vertices)
    uv_source = np.asarray(mesh.visual.uv)
    face_normals = np.asarray(mesh.face_normals)
    for fid, face in enumerate(faces):
        uv = uv_source[face].copy()
        uv[:, 1] = 1 - uv[:, 1]
        uv *= size
        lo = np.maximum(np.floor(uv.min(0)).astype(int), 0)
        hi = np.minimum(np.ceil(uv.max(0)).astype(int), size - 1)
        if np.any(hi < lo):
            continue
        matrix = np.column_stack((uv[0] - uv[2], uv[1] - uv[2]))
        if abs(np.linalg.det(matrix)) < 1e-12:
            continue
        yy, xx = np.mgrid[lo[1]:hi[1] + 1, lo[0]:hi[0] + 1]
        xy = np.column_stack((xx.ravel() + .5, yy.ravel() + .5))
        w = (xy - uv[2]) @ np.linalg.inv(matrix).T
        inside = (w[:, 0] >= -1e-7) & (w[:, 1] >= -1e-7) & (w.sum(1) <= 1 + 1e-7)
        w = np.column_stack((w[inside], 1 - w[inside].sum(1)))
        xs, ys = xx.ravel()[inside], yy.ravel()[inside]
        positions[ys, xs] = w @ vertices[face]
        normals[ys, xs] = face_normals[fid]
        covered[ys, xs] = True
    return positions, normals, covered


def nearest_padding(image, valid):
    if not valid.any():
        raise ValueError('No valid texture seed')
    indices = distance_transform_edt(~valid, return_distances=False, return_indices=True)
    return image[indices[0], indices[1]]


class SurfaceSampler:
    def __init__(self, mesh):
        self.mesh = mesh
        self.triangles = np.asarray(mesh.triangles)
        self.normals = np.asarray(mesh.face_normals)
        # Seven interior samples per triangle bound the candidate approximation.
        weights = np.array([[1/3]*3, [.8,.1,.1], [.1,.8,.1], [.1,.1,.8],
                            [.45,.45,.1], [.45,.1,.45], [.1,.45,.45]])
        cloud = np.einsum('sc,fcd->fsd', weights, self.triangles)
        self.tree = cKDTree(cloud.reshape(-1, 3))
        self.samples_per_face = len(weights)

    def query(self, points, target_normals, k=32, oriented=False):
        if oriented:
            if not hasattr(self, 'oriented_trees'):
                buckets = np.argmax(abs(self.normals), axis=1)
                buckets = buckets * 2 + (self.normals[np.arange(len(buckets)), buckets] < 0)
                self.oriented_trees = []
                cloud = np.asarray(self.tree.data).reshape(-1, self.samples_per_face, 3)
                for bucket in range(6):
                    faces = np.flatnonzero(buckets == bucket)
                    if len(faces):
                        self.oriented_trees.append((cKDTree(cloud[faces].reshape(-1, 3)), faces))
            choices = []
            for tree, faces in self.oriented_trees:
                _, chosen = tree.query(points, k=min(16, tree.n), workers=2)
                if chosen.ndim == 1:
                    chosen = chosen[:, None]
                choices.append(faces[chosen // self.samples_per_face])
            ids = np.concatenate(choices, axis=1)
            k = ids.shape[1]
        else:
            _, ids = self.tree.query(points, k=k, workers=2)
            ids = ids // self.samples_per_face
        tri = self.triangles[ids]
        repeated = np.broadcast_to(points[:, None, :], tri.shape[:2] + (3,))
        closest = trimesh.triangles.closest_point(tri.reshape(-1, 3, 3), repeated.reshape(-1, 3))
        closest = closest.reshape(len(points), k, 3)
        distances = np.linalg.norm(closest - points[:, None, :], axis=-1)
        dots = np.einsum('nki,ni->nk', self.normals[ids], target_normals)
        unfiltered = distances.argmin(1)
        rejected_nearest = dots[np.arange(len(points)), unfiltered] <= 0
        distances[dots <= 0] = np.inf
        selected = distances.argmin(1)
        chosen_dist = distances[np.arange(len(points)), selected]
        faces = ids[np.arange(len(points)), selected]
        closest = closest[np.arange(len(points)), selected]
        bary = trimesh.triangles.points_to_barycentric(self.triangles[faces], closest)
        uv = np.einsum('ni,nij->nj', bary, self.mesh.visual.uv[self.mesh.faces[faces]])
        chosen_dot = dots[np.arange(len(points)), selected]
        return uv, chosen_dist, chosen_dot, rejected_nearest


def transfer(a, b, output, size=2048):
    started = time.perf_counter()
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    source, target = one_mesh(a), one_mesh(b)
    data, _ = read_glb(b)
    pbr = data['materials'][0]['pbrMetallicRoughness']
    color_slot = data['textures'][pbr['baseColorTexture']['index']]['source']
    mr_slot = data['textures'][pbr['metallicRoughnessTexture']['index']]['source']
    print('RASTER', Path(b).name, flush=True)
    progress = output.with_suffix('.progress.txt')
    progress.write_text('rasterizing\n')
    positions, normals, covered = rasterize(target, size)
    ys, xs = np.where(covered)
    progress.write_text('rasterized '+str(len(xs))+' texels\n')
    sampler = SurfaceSampler(source)
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    mr = np.zeros((size, size, 3), dtype=np.uint8)
    valid = np.zeros_like(covered)
    max_distance = np.linalg.norm(target.extents) * .035
    rejected = expanded = misses = 0
    distances, dots = [], []
    material = source.visual.material
    # Decode each image once rather than in the sampling batches.
    color_image = np.asarray(material.baseColorTexture).astype(np.float32) / 255
    color_image[..., :3] = srgb_decode(color_image[..., :3])
    mr_image = np.asarray(material.metallicRoughnessTexture).astype(np.float32) / 255
    for start in range(0, len(xs), 4096):
        end = start + 4096
        bx, by = xs[start:end], ys[start:end]
        points, ns = positions[by, bx], normals[by, bx]
        uv, dist, dot, reject = sampler.query(points, ns)
        retry = ~np.isfinite(dist)
        if retry.any():
            expanded += int(retry.sum())
            uv2, d2, n2, _ = sampler.query(points[retry], ns[retry], oriented=True)
            uv[retry], dist[retry], dot[retry] = uv2, d2, n2
        good = np.isfinite(dist) & (dist <= max_distance) & (dot > 0)
        rejected += int(reject.sum())
        misses += int((~good).sum())
        distances.extend(dist[good].tolist())
        dots.extend(dot[good].tolist())
        cols = bilinear(color_image, uv[good], color=True)
        rgba[by[good], bx[good], :3] = cols[:, :3]
        rgba[by[good], bx[good], 3] = 255  # both source/target are OPAQUE
        mr[by[good], bx[good]] = bilinear(mr_image, uv[good])[:, :3]
        valid[by[good], bx[good]] = True
        if start % (4096 * 100) == 0:
            print('SAMPLED', start, '/', len(xs), 'misses', misses, flush=True)
            progress.write_text(f'sampled {start}/{len(xs)}; misses {misses}\n')
    rgba = nearest_padding(rgba, valid)
    mr = nearest_padding(mr, valid)
    proof = replace_images(b, output, {color_slot: rgba, mr_slot: mr})
    after = one_mesh(output)
    assert np.array_equal(target.vertices, after.vertices)
    assert np.array_equal(target.faces, after.faces)
    assert np.array_equal(target.visual.uv, after.visual.uv)
    assert np.array_equal(target.vertex_normals, after.vertex_normals)
    Image.fromarray(rgba).save(output.with_name(output.stem + '-basecolor.png'))
    Image.fromarray(mr).save(output.with_name(output.stem + '-metallic-roughness.png'))
    report = dict(source_a=str(a), source_b=str(b), output=str(output), size=size,
        source_a_sha256=hashlib.sha256(Path(a).read_bytes()).hexdigest(),
        source_b_sha256=hashlib.sha256(Path(b).read_bytes()).hexdigest(),
        output_sha256=hashlib.sha256(output.read_bytes()).hexdigest(),
        triangles=len(target.faces), vertices=len(target.vertices), covered_texels=len(xs),
        sampled_texels=int(valid.sum()), missed_covered_texels=misses,
        nearest_opposed_rejected=rejected, expanded_queries=expanded,
        accepted_min_dot=min(dots), distance_p50_p95_max=np.percentile(distances, [50,95,100]).tolist(),
        maximum_allowed_distance=max_distance,
        color='glTF sRGB decoded before bilinear filtering, re-encoded afterwards; no double gamma',
        hole_filling='exact nearest Euclidean texel (CPU EDT); copies a seed, no colour average',
        candidate_search='7 samples/triangle, 32 nearest candidates; orientation buckets (6 x 16) on failure; exact triangle projection within candidates',
        geometry_uv_normals_identical=True, **proof,
        basecolor_mean=rgba[..., :3].mean((0,1)).tolist(), seconds=time.perf_counter()-started)
    output.with_suffix('.json').write_text(json.dumps(report, indent=2, ensure_ascii=False)+'\n')
    progress.unlink(missing_ok=True)
    print('TRANSFER', json.dumps(report, ensure_ascii=False), flush=True)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--source-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--size', type=int, default=2048)
    args = parser.parse_args()
    for path in sorted(args.source_dir.glob('*-A-permissif.glb')):
        stem = path.name.removesuffix('-A-permissif.glb')
        transfer(path, path.with_name(stem+'-B-nvdiffrast.glb'),
                 args.output/(stem+'-hybride-interne.glb'), args.size)
