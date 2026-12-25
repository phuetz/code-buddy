"""
Headless Blender volume-quantile camera framing & Workbench Base Color sync.

Portions adapted and hardened under the MIT License from `genex-games/genex-desktop`
(`src/plugins/blender/wrapper.ts`, revision 9dfdd17):
Copyright (c) 2026 genex.games — see `THIRD_PARTY_NOTICES.md` at repository root.

Improvements over upstream:
- Zero hardcoded thresholds: loads & validates `src/config/defaults/blender-framing.json`
  (plus optional `$CODEBUDDY_HOME` / `$HOME` overlay and CLI overrides).
- Safe structured results on empty scenes, zero-volume planar meshes, NaN volumes,
  and collapsed single-point bounds (no division by zero, no uncaught exits).
- Cycle-safe shader graph traversal and 3->4 channel RGBA normalization when copying
  shader `Base Color` to `material.diffuse_color` for Workbench renders.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Any

RESULT_PREFIX = "CODEBUDDY_BLENDER_FRAMING "

ALLOWED_CONFIG_KEYS = {
    "volumeShare",
    "cameraMargin",
    "minExtent",
    "defaultViewportColor",
    "viewportColorTolerance",
    "maxTextureLinks",
    "previewResolution",
    "threeQuarterDirection",
    "frontDirection",
    "note",
}


def _default_config_path() -> Path:
    return Path(__file__).resolve().parents[2] / "src" / "config" / "defaults" / "blender-framing.json"


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def validate_framing_config(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("Invalid Blender framing config: root must be a JSON object")
    unknown = set(raw.keys()) - ALLOWED_CONFIG_KEYS
    if unknown:
        raise ValueError(f"Invalid Blender framing config: unknown field(s) {sorted(unknown)}")

    volume_share = raw.get("volumeShare")
    if not _is_finite_number(volume_share) or float(volume_share) <= 0.0 or float(volume_share) > 1.0:
        raise ValueError("Invalid Blender framing config: 'volumeShare' must be in (0, 1]")

    camera_margin = raw.get("cameraMargin")
    if not _is_finite_number(camera_margin) or float(camera_margin) < 1.0 or float(camera_margin) > 10.0:
        raise ValueError("Invalid Blender framing config: 'cameraMargin' must be in [1, 10]")

    min_extent = raw.get("minExtent")
    if not _is_finite_number(min_extent) or float(min_extent) <= 0.0 or float(min_extent) > 100.0:
        raise ValueError("Invalid Blender framing config: 'minExtent' must be in (0, 100]")

    tol = raw.get("viewportColorTolerance")
    if not _is_finite_number(tol) or float(tol) < 0.0 or float(tol) > 0.5:
        raise ValueError("Invalid Blender framing config: 'viewportColorTolerance' must be in [0, 0.5]")

    max_links = raw.get("maxTextureLinks")
    if not isinstance(max_links, int) or isinstance(max_links, bool) or max_links < 0 or max_links > 32:
        raise ValueError("Invalid Blender framing config: 'maxTextureLinks' must be an int in [0, 32]")

    default_color = raw.get("defaultViewportColor")
    if (
        not isinstance(default_color, list)
        or len(default_color) != 4
        or not all(_is_finite_number(c) and 0.0 <= float(c) <= 1.0 for c in default_color)
    ):
        raise ValueError("Invalid Blender framing config: 'defaultViewportColor' must be 4 floats in [0, 1]")

    res = raw.get("previewResolution")
    if (
        not isinstance(res, list)
        or len(res) != 2
        or not all(isinstance(v, int) and not isinstance(v, bool) and 8 <= v <= 8192 for v in res)
    ):
        raise ValueError("Invalid Blender framing config: 'previewResolution' must be [width, height] ints")

    def _check_dir(key: str) -> tuple[float, float, float]:
        vec = raw.get(key)
        if not isinstance(vec, list) or len(vec) != 3 or not all(_is_finite_number(c) for c in vec):
            raise ValueError(f"Invalid Blender framing config: '{key}' must be [x, y, z]")
        fx, fy, fz = float(vec[0]), float(vec[1]), float(vec[2])
        if math.hypot(fx, fy, fz) <= 1e-9:
            raise ValueError(f"Invalid Blender framing config: '{key}' cannot be zero")
        return (fx, fy, fz)

    return {
        "volumeShare": float(volume_share),
        "cameraMargin": float(camera_margin),
        "minExtent": float(min_extent),
        "defaultViewportColor": tuple(float(c) for c in default_color),
        "viewportColorTolerance": float(tol),
        "maxTextureLinks": int(max_links),
        "previewResolution": (int(res[0]), int(res[1])),
        "threeQuarterDirection": _check_dir("threeQuarterDirection"),
        "frontDirection": _check_dir("frontDirection"),
    }


def load_framing_config(config_path: str | None = None, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    path = Path(config_path) if config_path else _default_config_path()
    with open(path, "r", encoding="utf-8") as fh:
        raw = json.load(fh)

    if config_path is None:
        home = (os.environ.get("CODEBUDDY_HOME") or os.environ.get("HOME") or "").strip()
        if home:
            overlay = Path(home) / ".codebuddy" / "config" / "blender-framing.json"
            if overlay.is_file():
                try:
                    with open(overlay, "r", encoding="utf-8") as ovf:
                        raw = json.load(ovf)
                except Exception as exc:  # noqa: BLE001
                    print(f"[framing.py] ignored invalid overlay {overlay}: {exc}", file=sys.stderr)

    if overrides:
        merged = dict(raw)
        for key, value in overrides.items():
            if value is not None:
                merged[key] = value
        raw = merged

    return validate_framing_config(raw)


def collect_mesh_volume_samples(objects: list[Any], depsgraph: Any) -> list[dict[str, Any]]:
    import bmesh
    from mathutils import Vector

    samples: list[dict[str, Any]] = []
    for obj in objects:
        if getattr(obj, "type", None) != "MESH":
            continue
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        xs: list[float] = []
        ys: list[float] = []
        zs: list[float] = []
        try:
            for vert in mesh.vertices:
                world_co = evaluated.matrix_world @ vert.co
                xs.append(float(world_co.x))
                ys.append(float(world_co.y))
                zs.append(float(world_co.z))
            if not xs:
                for corner in obj.bound_box:
                    world_co = obj.matrix_world @ Vector(corner)
                    xs.append(float(world_co.x))
                    ys.append(float(world_co.y))
                    zs.append(float(world_co.z))
            volume = 0.0
            try:
                bm = bmesh.new()
                bm.from_mesh(mesh)
                bm.transform(evaluated.matrix_world)
                raw_vol = abs(float(bm.calc_volume(signed=True)))
                bm.free()
                if math.isfinite(raw_vol) and raw_vol > 0.0:
                    volume = raw_vol
            except Exception:  # noqa: BLE001
                volume = 0.0
        finally:
            evaluated.to_mesh_clear()

        if not xs:
            continue
        bounds = (min(xs), max(xs), min(ys), max(ys), min(zs), max(zs))
        samples.append({"name": str(obj.name)[:80], "volume": volume, "bounds": bounds})
    return samples


def _bbox_volume(bounds: tuple[float, float, float, float, float, float]) -> float:
    return max(0.0, bounds[1] - bounds[0]) * max(0.0, bounds[3] - bounds[2]) * max(0.0, bounds[5] - bounds[4])


def _union_bounds(bounds_list: list[tuple[float, float, float, float, float, float]]) -> tuple[float, float, float, float, float, float]:
    return (
        min(b[0] for b in bounds_list),
        max(b[1] for b in bounds_list),
        min(b[2] for b in bounds_list),
        max(b[3] for b in bounds_list),
        min(b[4] for b in bounds_list),
        max(b[5] for b in bounds_list),
    )


def select_framed_bounds(samples: list[dict[str, Any]], config: dict[str, Any]) -> dict[str, Any]:
    if not samples:
        return {
            "ok": False,
            "code": "NO_MESH_OBJECTS",
            "message": "Cannot frame camera: scene contains no mesh objects.",
        }

    volume_share = float(config["volumeShare"])
    total_bounds = _union_bounds([s["bounds"] for s in samples])
    total_volume = sum(float(s["volume"]) for s in samples)

    indexed = list(enumerate(samples))
    ordered = sorted(
        indexed,
        key=lambda item: (-float(item[1]["volume"]), -_bbox_volume(item[1]["bounds"]), item[0]),
    )

    if total_volume <= 0.0:
        span = max(
            total_bounds[1] - total_bounds[0],
            total_bounds[3] - total_bounds[2],
            total_bounds[5] - total_bounds[4],
        )
        return {
            "ok": True,
            "framedBounds": total_bounds,
            "totalBounds": total_bounds,
            "keptMeshes": [s["name"] for _, s in ordered],
            "excludedMeshes": [],
            "totalVolume": 0.0,
            "coveredVolume": 0.0,
            "zeroVolumeFallback": True,
            "degenerateBoundsFallback": span <= 0.0,
            "message": "All meshes reported zero closed volume; framed full valid mesh bounds.",
        }

    target = total_volume * volume_share
    eps = total_volume * 1e-12
    kept: list[dict[str, Any]] = []
    excluded: list[dict[str, Any]] = []
    covered = 0.0

    for _, sample in ordered:
        if not kept or (covered + eps) < target:
            kept.append(sample)
            covered += float(sample["volume"])
        else:
            excluded.append(sample)

    framed_bounds = _union_bounds([s["bounds"] for s in kept])
    span = max(
        framed_bounds[1] - framed_bounds[0],
        framed_bounds[3] - framed_bounds[2],
        framed_bounds[5] - framed_bounds[4],
    )
    return {
        "ok": True,
        "framedBounds": framed_bounds,
        "totalBounds": total_bounds,
        "keptMeshes": [s["name"] for s in kept],
        "excludedMeshes": [s["name"] for s in excluded],
        "totalVolume": total_volume,
        "coveredVolume": covered,
        "zeroVolumeFallback": False,
        "degenerateBoundsFallback": span <= 0.0,
        "message": f"Framed {len(kept)}/{len(ordered)} mesh(es) covering {(covered / total_volume) * 100.0:.1f}% of volume.",
    }


def compute_camera_pose_for_bounds(
    bounds: tuple[float, float, float, float, float, float],
    direction: tuple[float, float, float],
    horizontal_fov_rad: float,
    width: int,
    height: int,
    config: dict[str, Any],
) -> dict[str, Any]:
    from mathutils import Vector

    fx0, fx1, fy0, fy1, fz0, fz1 = bounds
    centre = Vector(((fx0 + fx1) / 2.0, (fy0 + fy1) / 2.0, (fz0 + fz1) / 2.0))
    raw_span = max(fx1 - fx0, fy1 - fy0, fz1 - fz0)
    min_extent = float(config["minExtent"])
    margin = float(config["cameraMargin"])
    extent = max(raw_span, min_extent)

    d_vec = Vector(direction).normalized()
    up_axis = "Y" if abs(d_vec.z) > 0.9999 else "Z"
    # Track quaternion: camera looks down -Z, so +Z points along d_vec; local +Y aligns with up_axis.
    rot = d_vec.to_track_quat("Z", up_axis) if up_axis == "Y" else _camera_track_quat_world_z_up(d_vec)
    inv = rot.inverted()

    tan_h = math.tan(horizontal_fov_rad / 2.0)
    tan_v = tan_h * (float(height) / float(width))

    if raw_span <= 0.0:
        dist = (extent / (2.0 * min(tan_h, tan_v))) * margin
    else:
        dist = extent
        corners = [Vector((x, y, z)) for x in (fx0, fx1) for y in (fy0, fy1) for z in (fz0, fz1)]
        for corner in corners:
            local = inv @ (corner - centre)
            dist = max(
                dist,
                float(local.z) + abs(float(local.x)) * margin / tan_h,
                float(local.z) + abs(float(local.y)) * margin / tan_v,
            )

    location = centre + d_vec * dist
    return {
        "centre": (float(centre.x), float(centre.y), float(centre.z)),
        "location": (float(location.x), float(location.y), float(location.z)),
        "rotationEuler": tuple(float(v) for v in rot.to_euler()),
        "distance": float(dist),
        "extent": float(extent),
        "clipStart": max(0.01, float(dist) * 0.01),
        "clipEnd": max(float(dist) * 10.0, 100.0),
    }


def _camera_track_quat_world_z_up(d_vec: Any) -> Any:
    # Blender's `d.to_track_quat("Z", "Y")` aligns camera +Z with d_vec and camera +Y toward world +Z!
    # (In Blender's track convention, the second argument "Y" names the CAMERA's up axis that tracks world +Z.)
    return d_vec.to_track_quat("Z", "Y")


def _find_base_color_socket(material: Any) -> Any:
    tree = getattr(material, "node_tree", None)
    if tree is None:
        return None
    for node in tree.nodes:
        if node.type == "OUTPUT_MATERIAL":
            surface = node.inputs.get("Surface")
            if surface is not None and surface.is_linked and len(surface.links) > 0:
                shader = surface.links[0].from_node
                return shader.inputs.get("Base Color") or shader.inputs.get("Color")
    return None


def _find_upstream_image_node(socket: Any, links_left: int, visited: set[int]) -> Any:
    if socket is None or not socket.is_linked or links_left <= 0 or len(socket.links) == 0:
        return None
    node = socket.links[0].from_node
    node_id = id(node)
    if node_id in visited:
        return None
    visited.add(node_id)
    if node.type == "TEX_IMAGE" and getattr(node, "image", None) is not None:
        return node
    for upstream in node.inputs:
        found = _find_upstream_image_node(upstream, links_left - 1, visited)
        if found is not None:
            return found
    return None


def _is_default_viewport_color(diffuse: Any, default_rgba: tuple[float, float, float, float], tol: float) -> bool:
    vals = list(diffuse)
    if len(vals) < 3:
        return False
    rgba = (float(vals[0]), float(vals[1]), float(vals[2]), float(vals[3]) if len(vals) >= 4 else 1.0)
    return all(abs(a - b) <= tol for a, b in zip(rgba, default_rgba))


def _to_rgba4(raw_color: Any) -> tuple[float, float, float, float] | None:
    try:
        vals = [float(c) for c in raw_color]
    except Exception:  # noqa: BLE001
        return None
    if len(vals) == 3:
        vals.append(1.0)
    if len(vals) != 4 or not all(math.isfinite(c) for c in vals):
        return None
    return (
        min(1.0, max(0.0, vals[0])),
        min(1.0, max(0.0, vals[1])),
        min(1.0, max(0.0, vals[2])),
        min(1.0, max(0.0, vals[3])),
    )


def sync_workbench_material_colors(materials: Any, config: dict[str, Any]) -> tuple[str, list[str]]:
    default_rgba = config["defaultViewportColor"]
    tol = float(config["viewportColorTolerance"])
    max_links = int(config["maxTextureLinks"])
    textured = False
    copied: list[str] = []

    for material in materials:
        if material is None:
            continue
        socket = _find_base_color_socket(material)
        if socket is None:
            continue
        image_node = _find_upstream_image_node(socket, max_links, set())
        if image_node is not None and getattr(material, "node_tree", None) is not None:
            material.node_tree.nodes.active = image_node
            textured = True
        elif not socket.is_linked and _is_default_viewport_color(material.diffuse_color, default_rgba, tol):
            rgba = _to_rgba4(socket.default_value)
            if rgba is not None:
                material.diffuse_color = rgba
                copied.append(str(material.name)[:80])

    return ("TEXTURE" if textured else "MATERIAL", copied)


def _import_model(filepath: str) -> None:
    import bpy

    lower = filepath.lower()
    if lower.endswith((".glb", ".gltf")):
        bpy.ops.import_scene.gltf(filepath=filepath)
    elif lower.endswith(".blend"):
        bpy.ops.wm.open_mainfile(filepath=filepath)
    elif lower.endswith(".obj"):
        bpy.ops.wm.obj_import(filepath=filepath)
    else:
        raise ValueError(f"Unsupported model extension for {filepath}")


def _emit(payload: dict[str, Any]) -> None:
    print(RESULT_PREFIX + json.dumps(payload), flush=True)


def _cli_main() -> int:
    import bpy

    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else sys.argv[1:]
    parser = argparse.ArgumentParser(description="Headless Blender volume-quantile framing preview")
    parser.add_argument("--out", required=True, help="Output PNG path")
    parser.add_argument("--script", default=None, help="Optional Python builder script to exec in an empty scene")
    parser.add_argument("--input", default=None, help="Optional 3D model (.glb/.gltf/.blend/.obj) to import")
    parser.add_argument("--engine", default="WORKBENCH", choices=["WORKBENCH", "CYCLES"])
    parser.add_argument("--front", action="store_true", help="Also render a <out>-front.png view")
    parser.add_argument("--width", type=int, default=None)
    parser.add_argument("--height", type=int, default=None)
    parser.add_argument("--volume-share", type=float, default=None)
    parser.add_argument("--camera-margin", type=float, default=None)
    parser.add_argument("--no-color-sync", action="store_true")
    parser.add_argument("--config", default=None, help="Optional JSON config path")
    args = parser.parse_args(argv)

    try:
        config = load_framing_config(
            args.config,
            {
                "volumeShare": args.volume_share,
                "cameraMargin": args.camera_margin,
            },
        )
    except Exception as exc:  # noqa: BLE001
        _emit({"ok": False, "error": str(exc), "renders": []})
        return 1

    bpy.ops.wm.read_factory_settings(use_empty=True)
    if args.input:
        try:
            _import_model(args.input)
        except Exception as exc:  # noqa: BLE001
            _emit({"ok": False, "error": f"Failed to import {args.input}: {exc}", "renders": []})
            return 1

    if args.script:
        try:
            source = Path(args.script).read_text(encoding="utf-8")
            exec(compile(source, args.script, "exec"), {"__name__": "__main__", "bpy": bpy, "math": math})
        except Exception as exc:  # noqa: BLE001
            _emit({"ok": False, "error": f"Scene script failed: {exc}", "renders": []})
            return 1

    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()
    mesh_objects = [o for o in scene.objects if o.type == "MESH"]
    samples = collect_mesh_volume_samples(mesh_objects, depsgraph)
    selection = select_framed_bounds(samples, config)
    if not selection.get("ok"):
        _emit(
            {
                "ok": False,
                "code": selection.get("code"),
                "error": selection.get("message", "Framing failed"),
                "renders": [],
            }
        )
        return 1

    width = int(args.width) if args.width else int(config["previewResolution"][0])
    height = int(args.height) if args.height else int(config["previewResolution"][1])
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"

    color_mode = "MATERIAL"
    copied_materials: list[str] = []
    if args.engine == "WORKBENCH":
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.display.shading.light = "STUDIO"
        if not args.no_color_sync:
            color_mode, copied_materials = sync_workbench_material_colors(bpy.data.materials, config)
        scene.display.shading.color_type = color_mode
    else:
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 16
        scene.cycles.use_denoising = False

    cam_data = bpy.data.cameras.new("cb-framed-cam")
    cam_data.sensor_fit = "HORIZONTAL"
    cam_obj = bpy.data.objects.new("cb-framed-cam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    framed_bounds = selection["framedBounds"]
    total_bounds = selection["totalBounds"]
    renders: list[str] = []

    pose_main = compute_camera_pose_for_bounds(
        framed_bounds,
        config["threeQuarterDirection"],
        float(cam_data.angle),
        width,
        height,
        config,
    )
    cam_obj.location = pose_main["location"]
    cam_obj.rotation_euler = pose_main["rotationEuler"]
    cam_data.clip_start = pose_main["clipStart"]
    cam_data.clip_end = pose_main["clipEnd"]

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    scene.render.filepath = args.out
    bpy.ops.render.render(write_still=True)
    renders.append(args.out)

    if args.front:
        out_front = (args.out[:-4] + "-front.png") if args.out.lower().endswith(".png") else (args.out + "-front.png")
        pose_front = compute_camera_pose_for_bounds(
            framed_bounds,
            config["frontDirection"],
            float(cam_data.angle),
            width,
            height,
            config,
        )
        cam_obj.location = pose_front["location"]
        cam_obj.rotation_euler = pose_front["rotationEuler"]
        cam_data.clip_start = pose_front["clipStart"]
        cam_data.clip_end = pose_front["clipEnd"]
        scene.render.filepath = out_front
        bpy.ops.render.render(write_still=True)
        renders.append(out_front)

    _emit(
        {
            "ok": True,
            "renders": renders,
            "cameraDistance": round(pose_main["distance"], 6),
            "framedSize": [
                round(framed_bounds[1] - framed_bounds[0], 6),
                round(framed_bounds[3] - framed_bounds[2], 6),
                round(framed_bounds[5] - framed_bounds[4], 6),
            ],
            "totalSize": [
                round(total_bounds[1] - total_bounds[0], 6),
                round(total_bounds[3] - total_bounds[2], 6),
                round(total_bounds[5] - total_bounds[4], 6),
            ],
            "keptMeshes": selection["keptMeshes"],
            "excludedMeshes": selection["excludedMeshes"],
            "colorMode": color_mode,
            "copiedMaterials": copied_materials,
            "zeroVolumeFallback": selection["zeroVolumeFallback"],
            "message": selection["message"],
        }
    )
    return 0


if __name__ == "__main__":
    sys.exit(_cli_main())
