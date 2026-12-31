"""Headless Cycles CPU; reproduces the passe-4 Lisa camera and lighting."""
import argparse
import json
import math
import sys
from pathlib import Path
import bpy
from mathutils import Matrix,Vector


def aim(obj,target):
    obj.rotation_euler=(Vector(target)-obj.location).to_track_quat('-Z','Y').to_euler()


def setup(resolution=720, objects=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene=bpy.context.scene
    scene.render.engine='CYCLES';scene.cycles.device='CPU'
    scene.cycles.samples=24;scene.cycles.use_denoising=True;scene.cycles.seed=16
    scene.render.threads_mode='FIXED';scene.render.threads=4
    scene.render.resolution_x=resolution
    scene.render.resolution_y=resolution if objects else int(resolution*1.35)
    scene.render.resolution_percentage=100
    scene.render.film_transparent=True
    scene.render.image_settings.file_format='PNG'
    scene.render.image_settings.color_mode='RGBA'
    scene.view_settings.view_transform='AgX'
    scene.world=bpy.data.worlds.new('Fond creme commun');scene.world.use_nodes=True
    scene.world.node_tree.nodes['Background'].inputs['Color'].default_value=(.72,.68,.60,1)
    scene.world.node_tree.nodes['Background'].inputs['Strength'].default_value=.65
    for name,pos,energy,size,color in [
        ('Cle',(-3,-4,4),320,4,(1,.88,.78)),
        ('Remplissage',(3,-2,3),240,3,(.86,.92,1)),
        ('Dos',(0,3,4),380,3,(1,.90,.77))]:
        data=bpy.data.lights.new(name,'AREA');data.energy=energy;data.size=size;data.color=color
        light=bpy.data.objects.new(name,data);scene.collection.objects.link(light)
        light.location=pos;aim(light,(0,0,.9))
    camera=bpy.data.objects.new('Camera commune',bpy.data.cameras.new('Camera commune'))
    scene.collection.objects.link(camera);scene.camera=camera
    camera.data.type='ORTHO';camera.data.ortho_scale=1.91
    return scene,camera


def load(path):
    before=set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    group=list(set(bpy.data.objects)-before)
    meshes=[o for o in group if o.type=='MESH']
    points=[o.matrix_world@Vector(c) for o in meshes for c in o.bound_box]
    low=Vector(tuple(min(v[i] for v in points) for i in range(3)))
    high=Vector(tuple(max(v[i] for v in points) for i in range(3)))
    return group,low,high


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--config',type=Path,required=True)
    args=parser.parse_args(sys.argv[sys.argv.index('--')+1:])
    config=json.loads(args.config.read_text());records=[]
    for task in config['tasks']:
        scene,camera=setup(config.get('resolution',720),task.get('objects',False))
        groups={};bounds={}
        for label,path in task['models'].items():
            group,low,high=load(path);groups[label]=group;bounds[label]=(low,high)
        # A/B/H share one transform from B. StableGen is a separate task,
        # normalized to exactly the passe-4 1.65 height and .825 target.
        reference=task.get('anchor',next(iter(groups)))
        low,high=bounds[reference]
        height=high.z-low.z
        scale=1.65/height if not task.get('objects') else 1.45/max(high-low)
        center=Vector(((low.x+high.x)/2,(low.y+high.y)/2,low.z))
        transform=Matrix.Scale(scale,4)@Matrix.Translation(-center)
        if task.get('objects'):
            transform=Matrix.Translation((0,0,.15))@transform
        for group in groups.values():
            for obj in group:
                if obj.parent not in group: obj.matrix_world=transform@obj.matrix_world
        bpy.context.view_layer.update()
        views=[('face',(0,-5,.86)),('trois-quarts',(3,-5,.95)),('profil',(5,0,.86)),('dos',(0,5,.86))]
        if task.get('objects'):
            views=[('face',(0,-5,2.3)),('trois-quarts',(3,-5,2.5)),('profil',(5,0,2.3)),('dos',(0,5,2.3))]
        for label,group in groups.items():
            out=Path(config['output'])/label;out.mkdir(parents=True,exist_ok=True)
            for key,other in groups.items():
                for obj in other: obj.hide_render=key!=label or obj.type!='MESH'
            for angle,loc in views:
                camera.location=loc;aim(camera,(0,0,.825))
                scene.render.filepath=str(out/(angle+'.png'))
                bpy.ops.render.render(write_still=True)
                records.append(dict(label=label,angle=angle,source=task['models'][label],
                     camera=list(loc),target=[0,0,.825],scale=scale,
                     common_transform=[list(row) for row in transform],
                     bounds=[list(bounds[label][0]),list(bounds[label][1])]))
        Path(config['output'],'render.json').write_text(json.dumps(dict(blender=bpy.app.version_string,
            engine='Cycles CPU',threads=4,samples=24,view_transform='AgX',
            resolution=config.get('resolution',720),ortho_scale=1.91,records=records),indent=2))
    print('RENDERED',len(records),flush=True)


if __name__=='__main__':main()
