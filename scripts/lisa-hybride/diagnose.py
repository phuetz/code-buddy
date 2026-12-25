"""Read-only job-102 evidence and world/voxel coordinate mismatch reproduction."""
import argparse
import hashlib
import json
from pathlib import Path




def main(output, job, sources):
    import numpy as np
    import trimesh
    JOB, SOURCES = job, sources
    records=[]
    for path in sorted(SOURCES.glob('*.glb')):
        mesh=next(iter(trimesh.load(path,force='scene',process=False).geometry.values()))
        textures={}
        for key in ['baseColorTexture','metallicRoughnessTexture']:
            values=np.asarray(getattr(mesh.visual.material,key))
            textures[key]=dict(size=list(values.shape),mean=values.mean((0,1)).tolist(),
                min=values.min((0,1)).tolist(),max=values.max((0,1)).tolist(),
                nonzero_values=int(np.count_nonzero(values)),all_zero=bool(not values.any()))
        vertices=mesh.vertices
        # Reverse GLB (x,z,-y) -> original TRELLIS (x,y,z).
        original=np.column_stack((vertices[:,0],-vertices[:,2],vertices[:,1]))
        low,high=original.min(0),original.max(0)
        # These are estimates from exported surface, NOT retained sparse tensors.
        estimated_sparse_shape=np.ceil((high+.5)*512).astype(int)
        physical_indices=np.stack(((low+.5)*512,(high+.5)*512))
        wrong_indices=np.stack(((low+.5)*estimated_sparse_shape,(high+.5)*estimated_sparse_shape))
        records.append(dict(name=path.name,sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
            textures=textures,original_xyz_bounds=[low.tolist(),high.tolist()],
            estimated_sparse_shape=estimated_sparse_shape.tolist(),
            physical_index_range=physical_indices.tolist(),wrong_index_range=wrong_indices.tolist(),
            estimated_disjoint_axes=(wrong_indices[1]<physical_indices[0]-2).tolist()))
    work=JOB/'executions/0396655cd82d4303b0f224b63c077f4e'
    log=(work/'execution.log').read_text(errors='replace')
    report=dict(job=str(JOB),log=str(work/'execution.log'),log_sha256=hashlib.sha256((work/'execution.log').read_bytes()).hexdigest(),
        log_bytes=(work/'execution.log').stat().st_size,tracebacks=log.count('Traceback'),
        sampling_83_percent=log.count('Sampling attributes:  83%'),
        exported_result=json.loads((work/'resultats.json').read_text()),assets=records,
        evidence_limit='Sparse coords, voxel_shape, UV coverage and prequantization attrs were not saved. Extents above are inferred from surface vertices, not GPU telemetry.',
        cause='Wrong world-to-voxel mapping: grid_size is the sparse occupied extent, not resolution. to_glb derives voxel_size from a full unit AABB divided by this extent.',
        correction='Pass mesh.voxel_size instead of grid_size; retain mesh.origin and full generation AABB; instrument mask and attrs and reject all-zero basecolor exports.')
    output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print('DIAGNOSED',len(records),'assets; tracebacks',report['tracebacks'])
    for row in records: print(row['name'],row['textures']['baseColorTexture']['mean'],row['estimated_disjoint_axes'])


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--job',type=Path,required=True)
    parser.add_argument('--sources',type=Path,required=True)
    args=parser.parse_args()
    main(args.output,args.job,args.sources)
