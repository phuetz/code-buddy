"""Small independent oracles for the transfer's risky operations (CPU only)."""
import importlib.util
from pathlib import Path
import sys
import unittest
import numpy as np
from PIL import Image
import trimesh

script=Path(__file__).resolve().parents[2]/'scripts/lisa-hybride/transfer.py'
spec=importlib.util.spec_from_file_location('hybrid_transfer',script)
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class TransferOracles(unittest.TestCase):
    def test_opposing_nearest_triangle_is_rejected(self):
        # Nearest triangle at z=0 points DOWN; farther z=.01 points UP.
        vertices=np.array([[-1,-1,0],[1,-1,0],[0,1,0],[-1,-1,.01],[1,-1,.01],[0,1,.01]])
        mesh=trimesh.Trimesh(vertices=vertices,faces=[[2,1,0],[3,4,5]],process=False,
             visual=trimesh.visual.TextureVisuals(uv=np.array([[.1,.1]]*3+[[.8,.8]]*3)))
        uv,dist,dot,rejected=m.SurfaceSampler(mesh).query(np.array([[0,0,.001]]),np.array([[0,0,1]]),k=14)
        self.assertTrue(rejected[0])
        self.assertGreater(dot[0],.99)
        self.assertAlmostEqual(dist[0],.009)
        np.testing.assert_allclose(uv,[[.8,.8]])

    def test_orientation_index_recovers_hidden_valid_surface(self):
        vertices=[];faces=[];uv=[]
        for index in range(80):
            z=index*.00001
            start=len(vertices)
            vertices.extend([[-1,-1,z],[1,-1,z],[0,1,z]])
            faces.append([start+2,start+1,start])
            uv.extend([[.1,.1]]*3)
        start=len(vertices)
        vertices.extend([[-1,-1,.01],[1,-1,.01],[0,1,.01]])
        faces.append([start,start+1,start+2]);uv.extend([[.8,.8]]*3)
        mesh=trimesh.Trimesh(vertices=vertices,faces=faces,process=False,
             visual=trimesh.visual.TextureVisuals(uv=np.array(uv)))
        sampler=m.SurfaceSampler(mesh)
        points=np.array([[0,0,.0003]]);normal=np.array([[0,0,1]])
        _,distance,_,_=sampler.query(points,normal,k=32)
        self.assertFalse(np.isfinite(distance[0]))
        coords,distance,dot,_=sampler.query(points,normal,oriented=True)
        self.assertTrue(np.isfinite(distance[0]))
        self.assertGreater(dot[0],.99)
        np.testing.assert_allclose(coords,[[.8,.8]])

    def test_padding_copies_nearest_seed_never_average(self):
        image=np.zeros((3,5,3),dtype=np.uint8)
        image[1,0]=[255,0,0];image[1,4]=[0,0,255]
        valid=np.zeros((3,5),dtype=bool);valid[1,0]=valid[1,4]=True
        filled=m.nearest_padding(image,valid)
        np.testing.assert_array_equal(filled[0,1],[255,0,0])
        np.testing.assert_array_equal(filled[0,3],[0,0,255])
        self.assertTrue(all(tuple(x) in [(255,0,0),(0,0,255)] for x in filled.reshape(-1,3)))

    def test_srgb_bilinear_midpoint_is_188(self):
        image=Image.fromarray(np.array([[[0,0,0],[255,255,255]]],dtype=np.uint8))
        value=m.bilinear(image,np.array([[.5,.5]]),color=True)
        np.testing.assert_array_equal(value,[[188,188,188]])

    def test_empty_padding_fails(self):
        with self.assertRaises(ValueError):
            m.nearest_padding(np.zeros((2,2,3),dtype=np.uint8),np.zeros((2,2),dtype=bool))

    def test_sparse_extent_is_not_physical_resolution(self):
        # Colour exists at physical voxel coordinates 198..314 inclusive.
        occupied=np.zeros(512);occupied[198:315]=1
        world=np.linspace(-.11,.11,100)
        correct=np.rint((world+.5)*512).astype(int)
        erroneous=np.rint((world+.5)*315).astype(int)
        self.assertEqual(occupied[correct].mean(),1)
        self.assertEqual(occupied[erroneous].mean(),0)


if __name__=='__main__': unittest.main()
