import blenderproc as bproc  # noqa: E402 — MUST be line 1 (BlenderProc requires its import at the very top, before any docstring/comment)

"""
BlenderProc scene script — the "simulate" leg of Code Buddy's simulate->perceive
loop. Driven headless by `src/tools/vision/blender-render.ts` via:

    blenderproc run scripts/blenderproc/scene.py -- \
        --assets <dir> --out <dir> --count <n> [--seed N --width W --height H --devices CUDA,HIP --volume-share F --camera-margin M]

Uses `framing.py` (volume-quantile framing loaded from validated JSON config
`src/config/defaults/blender-framing.json`, MIT attribution in `THIRD_PARTY_NOTICES.md`)
so thin appendages such as cables or antennas neither squash asset normalization
nor pull the scene camera far back.
"""

import argparse
import glob
import math
import os
import random
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framing import (  # noqa: E402
    collect_mesh_volume_samples,
    compute_camera_pose_for_bounds,
    load_framing_config,
    select_framed_bounds,
)

# A small COCO class subset relevant to an indoor companion robot. category_id
# must be stable across a run; names must match what the perceiver (YOLO/COCO)
# emits so scoring lines up label-for-label.
COCO_CLASSES = [
    "person", "chair", "couch", "potted plant", "bed", "dining table", "tv",
    "laptop", "mouse", "keyboard", "cell phone", "book", "bottle", "cup", "backpack",
]
CLASS_ID = {name: i + 1 for i, name in enumerate(COCO_CLASSES)}  # 1-based, 0 = background


def parse_args(argv):
    p = argparse.ArgumentParser()
    p.add_argument("--assets", required=True, help="assets root: <assets>/<coco_class>/*.glb")
    p.add_argument("--out", required=True, help="output dir (coco_annotations.json + images/)")
    p.add_argument("--count", type=int, default=8, help="number of scenes to render")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--width", type=int, default=640)
    p.add_argument("--height", type=int, default=480)
    p.add_argument("--devices", default="CUDA,HIP", help="GPU device types to try before CPU")
    p.add_argument("--volume-share", type=float, default=None, help="cumulative mesh volume share in (0, 1]")
    p.add_argument("--camera-margin", type=float, default=None, help="camera frustum margin >= 1")
    return p.parse_args(argv)


def discover_assets(assets_root):
    """Return [(filepath, coco_class), ...] for every model under <assets>/<class>/."""
    found = []
    for cls in os.listdir(assets_root):
        cls_dir = os.path.join(assets_root, cls)
        if not os.path.isdir(cls_dir) or cls not in CLASS_ID:
            continue
        for ext in ("*.glb", "*.gltf", "*.obj", "*.blend"):
            for f in glob.glob(os.path.join(cls_dir, "**", ext), recursive=True):
                found.append((f, cls))
    return found


def load_asset(path):
    """Load one model file, returning the BlenderProc MeshObjects it produced."""
    lower = path.lower()
    if lower.endswith((".glb", ".gltf")):
        return _load_gltf(path)
    if lower.endswith(".blend"):
        return bproc.loader.load_blend(path, obj_types=["mesh"])
    return bproc.loader.load_obj(path)  # .obj / .ply


def _load_gltf(path):
    import bpy
    before = set(bpy.context.scene.objects)
    bpy.ops.import_scene.gltf(filepath=path)
    new = [o for o in bpy.context.scene.objects if o not in before and o.type == "MESH"]
    return bproc.python.types.MeshObjectUtility.convert_to_meshes(new)


def configure_devices(devices):
    """Try the requested GPU device types; BlenderProc silently uses CPU if none."""
    try:
        bproc.renderer.set_render_devices(desired_gpu_device_type=[d.strip() for d in devices.split(",") if d.strip()])
    except Exception as e:  # noqa: BLE001 — never abort the render over device selection
        print(f"[scene.py] GPU device selection failed ({e}); falling back to CPU", file=sys.stderr)


def build_floor():
    floor = bproc.object.create_primitive("PLANE", scale=[4, 4, 1])
    floor.enable_rigidbody(active=False, collision_shape="BOX")
    floor.set_cp("category_id", 0)  # background
    return floor


def main():
    import bpy

    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    args = parse_args(argv)
    framing_cfg = load_framing_config(
        None,
        {
            "volumeShare": args.volume_share,
            "cameraMargin": args.camera_margin,
        },
    )
    random.seed(args.seed)

    bproc.init()
    configure_devices(args.devices)
    bproc.camera.set_resolution(args.width, args.height)
    bproc.renderer.enable_segmentation_output(
        map_by=["category_id", "instance", "name"],
        default_values={"category_id": 0, "name": "none"},
    )

    catalog = discover_assets(args.assets)
    if not catalog:
        print(f"[scene.py] no assets under {args.assets}/<coco_class>/ — nothing to render", file=sys.stderr)
        sys.exit(2)

    build_floor()

    for scene_idx in range(args.count):
        bproc.utility.reset_keyframes()
        placed = []
        n = random.randint(2, 5)
        max_obj = 6
        for _ in range(n):
            if len(placed) >= max_obj:
                break
            path, cls = random.choice(catalog)
            try:
                objs = load_asset(path)
            except Exception as e:  # noqa: BLE001
                print(f"[scene.py] skip asset {path}: {e}", file=sys.stderr)
                continue

            kept_objs = []
            for o in objs:
                nm = o.get_name()
                if len(placed) + len(kept_objs) >= max_obj or any(t in nm for t in ("LOD1", "LOD2", "LOD3")):
                    o.delete()
                    continue
                kept_objs.append(o)

            if not kept_objs:
                continue

            # Normalize multi-mesh asset scale using 95% volume bounds so an antenna
            # does not shrink the main body to a speck.
            depsgraph = bpy.context.evaluated_depsgraph_get()
            asset_samples = collect_mesh_volume_samples([o.blender_obj for o in kept_objs], depsgraph)
            asset_sel = select_framed_bounds(asset_samples, framing_cfg)
            if asset_sel.get("ok"):
                fb = asset_sel["framedBounds"]
                md = max(fb[1] - fb[0], fb[3] - fb[2], fb[5] - fb[4])
            else:
                md = 0.0

            slot = len(placed)
            gx = ((slot % 3) - 1) * 0.8 + random.uniform(-0.08, 0.08)
            gy = ((slot // 3) - 1) * 0.8 + random.uniform(-0.08, 0.08)
            yaw = random.uniform(0, 2.0 * math.pi)
            scale_factor = (0.8 / md) if md > 1e-6 else 1.0

            for o in kept_objs:
                o.set_cp("category_id", CLASS_ID[cls])
                o.blender_obj.pass_index = len(placed) + 1
                if md > 1e-6:
                    o.set_scale([scale_factor] * 3)
                o.set_rotation_euler([0, 0, yaw])
                o.set_location([gx, gy, 0.0])
                zmin = float(o.get_bound_box().min(axis=0)[2])
                o.set_location([gx, gy, -zmin + 0.002])
                placed.append(o)

        light = bproc.types.Light()
        light.set_type(random.choice(["POINT", "SUN", "AREA"]))
        light.set_location([random.uniform(-3, 3), random.uniform(-3, 3), random.uniform(3, 6)])
        light.set_energy(random.uniform(300, 1500))

        # Frame the camera on the 95% cumulative volume of placed foreground meshes
        # along a domain-randomized view direction instead of a fixed hardcoded distance.
        depsgraph = bpy.context.evaluated_depsgraph_get()
        placed_samples = collect_mesh_volume_samples([o.blender_obj for o in placed], depsgraph)
        scene_sel = select_framed_bounds(placed_samples, framing_cfg)
        view_dir = (
            random.uniform(-0.45, 0.45),
            random.uniform(-1.0, -0.75),
            random.uniform(0.35, 0.65),
        )
        cam_fov = float(bpy.context.scene.camera.data.angle) if bpy.context.scene.camera else (2.0 * math.atan(18.0 / 50.0))
        if scene_sel.get("ok"):
            pose = compute_camera_pose_for_bounds(
                scene_sel["framedBounds"],
                view_dir,
                cam_fov,
                args.width,
                args.height,
                framing_cfg,
            )
            target = np.array(pose["centre"])
            cam_loc = np.array(pose["location"])
        else:
            target = np.array([0.0, 0.0, 0.4])
            cam_loc = np.array([random.uniform(-1.2, 1.2), random.uniform(-4.0, -3.0), random.uniform(1.6, 2.6)])

        rot = bproc.camera.rotation_from_forward_vec(target - cam_loc)
        bproc.camera.add_camera_pose(bproc.math.build_transformation_mat(list(cam_loc), rot))

        data = bproc.renderer.render()
        bproc.writer.write_coco_annotations(
            args.out,
            instance_segmaps=data["instance_segmaps"],
            instance_attribute_maps=data["instance_attribute_maps"],
            colors=data["colors"],
            color_file_format="JPEG",
            append_to_existing_output=scene_idx > 0,
        )

        for o in placed:
            o.delete()

    import json
    coco_path = os.path.join(args.out, "coco_annotations.json")
    try:
        id_to_class = {v: k for k, v in CLASS_ID.items()}
        with open(coco_path, "r", encoding="utf-8") as f:
            coco = json.load(f)
        by_id = {}
        for c in coco.get("categories", []):
            if c.get("id") in id_to_class:
                c["name"] = id_to_class[c["id"]]
            by_id[c["id"]] = c
        coco["categories"] = [by_id[k] for k in sorted(by_id)]
        with open(coco_path, "w", encoding="utf-8") as f:
            json.dump(coco, f)
        print(f"[scene.py] normalized {len(coco['categories'])} COCO categories to class names")
    except Exception as e:  # noqa: BLE001
        print(f"[scene.py] COCO category post-process skipped: {e}", file=sys.stderr)

    print(f"[scene.py] wrote COCO for {args.count} scene(s) → {args.out}")


if __name__ == "__main__":
    main()
