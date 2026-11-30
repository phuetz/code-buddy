"""Independent pygltflib inspection of final files, not cached transfer objects."""
import argparse
import hashlib
import io
import json
from pathlib import Path
from PIL import Image
import numpy as np
from pygltflib import GLTF2


def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()


def verify(source_dir,output):
    rows=[]
    for hybrid in sorted(output.glob('*-hybride-interne.glb')):
        stem=hybrid.name.removesuffix('-hybride-interne.glb')
        source=source_dir/(stem+'-B-nvdiffrast.glb')
        before,after=GLTF2().load(str(source)),GLTF2().load(str(hybrid))
        original,new=before.binary_blob(),after.binary_blob()
        assert new[:len(original)]==original, 'Original binary bytes changed'
        before_json,after_json=json.loads(before.to_json()),json.loads(after.to_json())
        for field in ['meshes','accessors','nodes','scenes','materials']:
            assert before_json.get(field)==after_json.get(field),field
        assert after.asset.extras['vendable'] is False
        assert after.asset.extras['nvdiffrast'] is True
        images=[]
        for image in after.images:
            assert image.uri is None
            view=after.bufferViews[image.bufferView]
            pixels=np.asarray(Image.open(io.BytesIO(new[view.byteOffset:view.byteOffset+view.byteLength])))
            assert pixels.shape[:2]==(2048,2048)
            assert pixels.any(), 'All-zero image'
            images.append(dict(size=list(pixels.shape),mean=pixels.mean((0,1)).tolist(),
                maximum=pixels.max((0,1)).tolist(),all_zero=False))
        rows.append(dict(file=str(hybrid),sha256=digest(hybrid),bytes=hybrid.stat().st_size,
            original_binary_preserved=True,geometry_normals_uv_materials_preserved=True,
            internal_nonvendable=True,images=images))
    assert len(rows)==3,'Expected exactly three final hybrid models'
    return dict(validator='pygltflib independent reload; original BIN prefix + geometry JSON equality',assets=rows)


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--source-dir',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True);parser.add_argument('--report',type=Path,required=True)
    args=parser.parse_args();data=verify(args.source_dir,args.output)
    args.report.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n')
    print('VERIFIED',len(data['assets']),'GLB; geometry/UV/normals unchanged; images nonzero; internal markers intact')
