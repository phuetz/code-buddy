#!/usr/bin/env python3
"""Robot eyes — semantic vision sidecar (the eye that UNDERSTANDS, not just moves).

Owns one camera and feeds bounded semantic state machines:
  • person : person present/lost → person_entered / person_lost (absence grace)
             backend: MediaPipe face detector, or optional YOLOv8 / RT-DETRv2 person detector
  • drowsy : MediaPipe eyeBlink blendshape closed ≥ N s → drowsy (Vigil)
A cheap motion gate (frame-diff) skips inference when nothing moves and emits a
rate-limited keyframe so the brain's local VLM can refresh its scene description.

Events go to Code Buddy's sensory bridge (ws://127.0.0.1:8129) as SensoryEvents
AND to ~/.codebuddy/companion/events.jsonl (audit/stats). 100% local, $0.
"""
import json
import math
import os
import secrets
import sys
import time
from collections import deque
from statistics import median

import cv2
import numpy as np

BRIDGE_URL = os.environ.get("BUDDY_SENSE_BRIDGE_URL", "ws://127.0.0.1:8129")
TOKEN = os.environ.get("BUDDY_SENSE_TOKEN", "")
CAMERA_INDEX = int(os.environ.get("BUDDY_SENSE_CAMERA_INDEX", "0"))
CAMERA_NAME = os.environ.get("BUDDY_VISION_CAMERA_NAME", "brio")
FRAME_DIR = os.path.expanduser(os.environ.get("BUDDY_SENSE_FRAME_DIR", "~/.codebuddy/companion"))
EVENTS_LOG = os.path.join(FRAME_DIR, "events.jsonl")
EVENTS_LOG_MAX_BYTES = min(
    50 * 1024 * 1024,
    max(1 * 1024 * 1024, int(os.environ.get("BUDDY_VISION_EVENTS_LOG_MAX_BYTES", str(5 * 1024 * 1024)))),
)
MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", "face_landmarker.task")
FPS = float(os.environ.get("BUDDY_VISION_FPS", "4"))
MOTION_THRESH = float(os.environ.get("BUDDY_VISION_MOTION", "0.02"))
MOTION_MIN_LUMA = min(255.0, max(0.0, float(os.environ.get("BUDDY_VISION_MIN_LUMA", "12"))))
MOTION_PIXEL_DIFF = 25
MOTION_NOISE_WINDOW = min(
    600,
    max(8, int(os.environ.get("BUDDY_VISION_NOISE_WINDOW", "120"))),
)
PERSON_BACKEND = os.environ.get("BUDDY_VISION_PERSON_BACKEND", "mediapipe").strip().lower()
YOLO_MODEL = os.environ.get("BUDDY_VISION_YOLO_MODEL", "").strip()
YOLO_CONF = float(os.environ.get("BUDDY_VISION_YOLO_CONF", "0.35"))
YOLO_IOU = float(os.environ.get("BUDDY_VISION_YOLO_IOU", "0.7"))
YOLO_DEVICE = os.environ.get("BUDDY_VISION_YOLO_DEVICE", "").strip()
YOLO_CLASSES = os.environ.get("BUDDY_VISION_YOLO_CLASSES", "0")
# Opt-in strict : sans cette valeur exacte, aucune sonde ni bibliothèque CUDA.
VISION_GPU = os.environ.get("CODEBUDDY_VISION_GPU", "") == "true"
MAX_PERSONS = min(8, max(1, int(os.environ.get("BUDDY_VISION_MAX_PERSONS", "1"))))
TRACK_IOU = min(0.9, max(0.05, float(os.environ.get("BUDDY_VISION_TRACK_IOU", "0.2"))))
# Spatial estimate (off with BUDDY_VISION_SPATIAL=false). The camera field of
# view drives the angles and the pinhole focal length used for distance.
SPATIAL_ENABLED = os.environ.get("BUDDY_VISION_SPATIAL", "true").strip().lower() not in ("0", "false", "off", "no")
DIAGONAL_FOV_DEG = min(170.0, max(20.0, float(os.environ.get("BUDDY_VISION_DFOV_DEG", "90"))))
HORIZONTAL_FOV_DEG = os.environ.get("BUDDY_VISION_HFOV_DEG", "").strip()
DISTANCE_SCALE = min(5.0, max(0.2, float(os.environ.get("BUDDY_VISION_DISTANCE_SCALE", "1"))))
MIRRORED = os.environ.get("BUDDY_VISION_MIRRORED", "false").strip().lower() in ("1", "true", "on", "yes")
FACING_MAX_DEG = min(60.0, max(5.0, float(os.environ.get("BUDDY_VISION_FACING_MAX_DEG", "25"))))
EPISODE_SESSION = secrets.token_hex(4)
MOTION_FRAME_SLOTS = min(128, max(16, int(os.environ.get("BUDDY_VISION_MOTION_FRAME_SLOTS", "32"))))
SEMANTIC_FRAME_SLOTS = min(256, max(64, int(os.environ.get("BUDDY_VISION_SEMANTIC_FRAME_SLOTS", "64"))))
motion_frame_sequence = 0
semantic_frame_sequence = 0
os.makedirs(FRAME_DIR, exist_ok=True)


def now_ms() -> int:
    return int(time.time() * 1000)


class Bridge:
    """Reconnecting WebSocket client to the Code Buddy sensory bridge."""

    def __init__(self, url: str, token: str):
        self.url, self.token, self.ws = url, token, None
        self.websocket_missing = False

    def connect(self) -> None:
        if self.websocket_missing:
            return
        try:
            import websocket  # websocket-client
            # suppress_origin: the bridge rejects connections carrying an Origin
            # header (anti-CSWSH) — we must not send one.
            self.ws = websocket.create_connection(self.url, timeout=5, suppress_origin=True)
            print(f"[vision] bridge connected → {self.url}", flush=True)
        except ModuleNotFoundError:
            self.websocket_missing = True
            self.ws = None
            print("[vision] missing websocket-client — install it to emit events to Code Buddy", file=sys.stderr)
        except Exception:
            self.ws = None

    def emit(self, kind: str, salience: int, payload: dict) -> None:
        frame = {"modality": "vision", "kind": kind, "ts_ms": now_ms(), "salience": salience, "payload": payload}
        if self.token:
            frame["token"] = self.token
        msg = json.dumps(frame)
        for _ in range(2):
            if self.ws is None:
                self.connect()
            try:
                self.ws.send(msg)
                return
            except Exception:
                self.ws = None


def log_event(rec: dict) -> None:
    try:
        if os.path.exists(EVENTS_LOG) and os.path.getsize(EVENTS_LOG) >= EVENTS_LOG_MAX_BYTES:
            os.replace(EVENTS_LOG, f"{EVENTS_LOG}.1")
        with open(EVENTS_LOG, "a") as f:
            f.write(json.dumps(rec) + "\n")
    except Exception:
        pass


def atomic_write_jpeg(path: str, frame) -> str | None:
    temporary = f"{path}.{os.getpid()}.{secrets.token_hex(3)}.tmp.jpg"
    try:
        if not cv2.imwrite(temporary, frame):
            return None
        os.replace(temporary, path)
        return path
    except Exception:
        return None
    finally:
        try:
            if os.path.exists(temporary):
                os.unlink(temporary)
        except Exception:
            pass


def save_keyframe(frame) -> str | None:
    """Semantic transition keyframe in a bounded, atomically replaced ring."""
    global semantic_frame_sequence
    slot = semantic_frame_sequence % SEMANTIC_FRAME_SLOTS
    semantic_frame_sequence += 1
    return atomic_write_jpeg(os.path.join(FRAME_DIR, f"semantic-{slot:03d}.jpg"), frame)


def save_motion_keyframe(frame) -> str | None:
    """Write into a bounded ring so continuous perception cannot fill the disk."""
    global motion_frame_sequence
    slot = motion_frame_sequence % MOTION_FRAME_SLOTS
    motion_frame_sequence += 1
    path = os.path.join(FRAME_DIR, f"motion-{slot:02d}.jpg")
    return atomic_write_jpeg(path, frame)


class VisionSample:
    def __init__(self, present: bool, eye_closed=None, evidence=None, detections=None):
        self.present = present
        self.eye_closed = eye_closed
        self.evidence = evidence or {}
        self.detections = detections or []


def normalized_box(x1: float, y1: float, x2: float, y2: float, width: int, height: int) -> dict | None:
    """Return a bounded camera-relative box; never imply depth or metric position."""
    if width <= 0 or height <= 0:
        return None
    left = min(1.0, max(0.0, x1 / width))
    top = min(1.0, max(0.0, y1 / height))
    right = min(1.0, max(0.0, x2 / width))
    bottom = min(1.0, max(0.0, y2 / height))
    if right <= left or bottom <= top:
        return None
    return {
        "x": round(left, 6),
        "y": round(top, 6),
        "width": round(right - left, 6),
        "height": round(bottom - top, 6),
    }


# Mean adult interpupillary distance; individual values span ~54-74 mm, so a
# distance built on it is an estimate (±15 % before calibration).
MEAN_IPD_M = 0.063
RIGHT_IRIS_CENTER = 468
LEFT_IRIS_CENTER = 473


def horizontal_fov_deg(width: int, height: int) -> float:
    """Horizontal field of view, from the explicit value or the diagonal one."""
    if HORIZONTAL_FOV_DEG:
        return min(170.0, max(10.0, float(HORIZONTAL_FOV_DEG)))
    diagonal = math.hypot(width, height)
    half = math.atan(math.tan(math.radians(DIAGONAL_FOV_DEG) / 2) * width / diagonal)
    return math.degrees(2 * half)


def head_yaw_pitch(matrix) -> tuple[float, float] | None:
    """Yaw/pitch (degrees) of the face forward axis from MediaPipe's 4x4 pose."""
    try:
        rotation = np.asarray(matrix, dtype=float)[:3, :3]
    except (TypeError, ValueError, IndexError):
        return None
    if rotation.shape != (3, 3) or not np.all(np.isfinite(rotation)):
        return None
    forward = rotation @ np.array([0.0, 0.0, 1.0])
    yaw = math.degrees(math.atan2(forward[0], forward[2]))
    pitch = math.degrees(math.atan2(-forward[1], math.hypot(forward[0], forward[2])))
    return yaw, pitch


def estimate_spatial(landmarks, width: int, height: int, yaw_pitch=None) -> dict | None:
    """Estimate where a face is relative to the camera — an ESTIMATE, not a measure.

    azimuthDeg > 0 means the robot's right (camera frame, un-mirrored), elevation
    > 0 means above the optical axis. distanceM uses the mean interpupillary
    distance corrected for head yaw, scaled by BUDDY_VISION_DISTANCE_SCALE (set
    it once from a tape-measured distance). Returns None when the iris landmarks
    are missing (older model) or the geometry is degenerate.
    """
    if width <= 0 or height <= 0 or len(landmarks) <= LEFT_IRIS_CENTER:
        return None
    right_iris = landmarks[RIGHT_IRIS_CENTER]
    left_iris = landmarks[LEFT_IRIS_CENTER]
    center_x = (right_iris.x + left_iris.x) / 2
    center_y = (right_iris.y + left_iris.y) / 2
    if MIRRORED:
        center_x = 1.0 - center_x
    hfov = horizontal_fov_deg(width, height)
    focal_px = (width / 2) / math.tan(math.radians(hfov) / 2)
    azimuth = math.degrees(math.atan(((center_x - 0.5) * width) / focal_px))
    elevation = math.degrees(math.atan(((0.5 - center_y) * height) / focal_px))
    ipd_px = math.hypot((right_iris.x - left_iris.x) * width, (right_iris.y - left_iris.y) * height)
    if not math.isfinite(ipd_px) or ipd_px < 2:
        return None
    yaw = pitch = None
    foreshortening = 1.0
    if yaw_pitch is not None:
        yaw, pitch = yaw_pitch
        foreshortening = max(0.5, math.cos(math.radians(min(60.0, abs(yaw)))))
    distance = focal_px * MEAN_IPD_M / (ipd_px / foreshortening) * DISTANCE_SCALE
    if not math.isfinite(distance) or distance <= 0:
        return None
    spatial = {
        "basis": "estimate-ipd-v1",
        "azimuthDeg": round(azimuth, 1),
        "elevationDeg": round(elevation, 1),
        "distanceM": round(min(20.0, distance), 2),
    }
    if yaw is not None and pitch is not None:
        # Facing the robot = the head points back toward the camera. Measured
        # on real frames: yaw < 0 is a head turned toward image-left, pitch > 0
        # a head tilted down. A person on the image right (azimuth > 0) who
        # looks at the robot turns left (yaw ~ -azimuth); a person above the
        # axis (elevation > 0) looks down (pitch ~ +elevation).
        spatial["headYawDeg"] = round(yaw, 1)
        spatial["headPitchDeg"] = round(pitch, 1)
        spatial["facing"] = (
            abs(yaw + azimuth) <= FACING_MAX_DEG
            and abs(pitch - elevation) <= FACING_MAX_DEG
        )
    return spatial


def safe_spatial(value) -> dict | None:
    """Allowlist the spatial estimate: bounded numbers and one boolean only."""
    if not isinstance(value, dict) or value.get("basis") != "estimate-ipd-v1":
        return None
    bounds = {
        "azimuthDeg": (-90.0, 90.0),
        "elevationDeg": (-90.0, 90.0),
        "distanceM": (0.01, 20.0),
        "headYawDeg": (-180.0, 180.0),
        "headPitchDeg": (-180.0, 180.0),
    }
    out = {"basis": "estimate-ipd-v1"}
    for key, (low, high) in bounds.items():
        item = value.get(key)
        if item is None and key.startswith("head"):
            continue
        if type(item) not in (int, float) or not math.isfinite(item) or not low <= item <= high:
            return None
        out[key] = round(float(item), 2 if key == "distanceM" else 1)
    if isinstance(value.get("facing"), bool) and "headYawDeg" in out:
        out["facing"] = value["facing"]
    return out


class MediaPipeFaceDetector:
    """MediaPipe face presence + eye-blink evidence for person/drowsy detectors."""

    def __init__(self, model_path: str, max_faces: int = MAX_PERSONS):
        if not os.path.exists(model_path):
            print(f"[vision] missing model {model_path} — download face_landmarker.task", file=sys.stderr)
            sys.exit(1)
        import mediapipe as mp
        from mediapipe.tasks import python as mp_python
        from mediapipe.tasks.python import vision as mp_vision

        self.mp = mp
        opts = mp_vision.FaceLandmarkerOptions(
            base_options=mp_python.BaseOptions(model_asset_path=model_path),
            output_face_blendshapes=True,
            output_facial_transformation_matrixes=SPATIAL_ENABLED,
            num_faces=min(8, max(1, max_faces)),
            running_mode=mp_vision.RunningMode.IMAGE,
        )
        self.landmarker = mp_vision.FaceLandmarker.create_from_options(opts)

    def detect(self, frame) -> VisionSample:
        rgb = np.ascontiguousarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
        result = self.landmarker.detect(self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=rgb))
        face_present = len(result.face_landmarks) > 0
        all_blendshapes = result.face_blendshapes or []
        eye_closed = None
        height, width = frame.shape[:2]
        if len(result.face_landmarks) == 1 and all_blendshapes:
            bs = {c.category_name: c.score for c in all_blendshapes[0]}
            eye_closed = (bs.get("eyeBlinkLeft", 0.0) + bs.get("eyeBlinkRight", 0.0)) / 2.0
        evidence = {"detector": "mediapipe_face", "frameWidth": width, "frameHeight": height}
        detections = []
        for index, landmarks in enumerate(result.face_landmarks):
            box = normalized_box(
                min(point.x for point in landmarks) * width,
                min(point.y for point in landmarks) * height,
                max(point.x for point in landmarks) * width,
                max(point.y for point in landmarks) * height,
                width,
                height,
            )
            if box:
                detection_eye_closed = None
                if index < len(all_blendshapes):
                    blendshapes = {
                        category.category_name: category.score
                        for category in all_blendshapes[index]
                    }
                    detection_eye_closed = (
                        blendshapes.get("eyeBlinkLeft", 0.0)
                        + blendshapes.get("eyeBlinkRight", 0.0)
                    ) / 2.0
                detection = {
                    "box2d": box,
                    "confidence": 0.8,
                    "eyeClosed": detection_eye_closed,
                }
                if SPATIAL_ENABLED:
                    matrices = getattr(result, "facial_transformation_matrixes", None) or []
                    pose = head_yaw_pitch(matrices[index]) if index < len(matrices) else None
                    spatial = estimate_spatial(landmarks, width, height, pose)
                    if spatial:
                        detection["spatial"] = spatial
                detections.append(detection)
        detections.sort(key=lambda item: (
            item["box2d"]["x"], item["box2d"]["y"],
            item["box2d"]["width"], item["box2d"]["height"],
        ))
        if detections:
            evidence["box2d"] = detections[0]["box2d"]
            evidence["confidence"] = detections[0]["confidence"]
            if detections[0].get("spatial"):
                evidence["spatial"] = detections[0]["spatial"]
        if eye_closed is not None:
            evidence["eyeClosed"] = round(float(eye_closed), 4)
        return VisionSample(face_present, eye_closed, evidence, detections)


class YoloPersonDetector:
    """YOLOv8 person detector. Intended for robust full-body presence sensing."""

    def __init__(self, model_path: str):
        if not model_path:
            print("[vision] BUDDY_VISION_PERSON_BACKEND=yolo requires BUDDY_VISION_YOLO_MODEL or ~/vision_tests/yolov8n.onnx", file=sys.stderr)
            sys.exit(1)
        try:
            from ultralytics import YOLO
        except Exception as exc:
            print(f"[vision] ultralytics unavailable for YOLO backend: {exc}", file=sys.stderr)
            print("[vision] install with: BUDDY_VISION_INSTALL_YOLO=1 ./setup.sh", file=sys.stderr)
            sys.exit(1)
        self.model_path = model_path
        self.model = YOLO(model_path, task="detect")
        self.classes = parse_yolo_classes(YOLO_CLASSES)

    def detect(self, frame) -> VisionSample:
        kwargs = {
            "source": frame,
            "classes": self.classes,
            "conf": YOLO_CONF,
            "iou": YOLO_IOU,
            "verbose": False,
        }
        if YOLO_DEVICE:
            kwargs["device"] = YOLO_DEVICE
        result = self.model.predict(**kwargs)[0]
        detections = []
        height, width = frame.shape[:2]
        if result.boxes is not None:
            for item in result.boxes:
                conf = float(item.conf[0].item())
                xyxy = [float(v) for v in item.xyxy[0].tolist()]
                box2d = normalized_box(xyxy[0], xyxy[1], xyxy[2], xyxy[3], width, height)
                if box2d:
                    detections.append({
                        "confidence": round(conf, 4),
                        "box2d": box2d,
                    })
        detections.sort(key=lambda item: (
            -item["confidence"], item["box2d"]["x"], item["box2d"]["y"],
        ))
        detections = detections[:MAX_PERSONS]
        best = detections[0] if detections else None
        evidence = {
            "detector": "yolov8",
            "model": self.model_path,
            "confidence": round(best["confidence"], 4) if best else 0.0,
            "frameWidth": width,
            "frameHeight": height,
        }
        if best:
            evidence["box2d"] = best["box2d"]
        return VisionSample(best is not None, None, evidence, detections)


class RtDetrPersonDetector:
    """RT-DETRv2 (Apache-2.0) en ONNX : présence de corps entiers, CPU ou GPU."""

    def __init__(self):
        import rtdetr

        self.config = rtdetr.load_config()
        self.model_path = self.config["modelPath"]
        if not os.path.isfile(self.model_path):
            print(f"[vision] modèle RT-DETR absent : {self.model_path}", file=sys.stderr)
            print("[vision] installation : buddy-vision/setup-rtdetr.sh", file=sys.stderr)
            sys.exit(1)
        try:
            self.engine = rtdetr.RtDetrOnnx(self.model_path, self.config, VISION_GPU)
        except Exception as exc:
            print(f"[vision] backend rtdetr inutilisable : {exc}", file=sys.stderr)
            print("[vision] installation : buddy-vision/setup-rtdetr.sh", file=sys.stderr)
            sys.exit(1)

    def detect(self, frame) -> VisionSample:
        import rtdetr

        height, width = frame.shape[:2]
        logits, boxes = self.engine.run(rtdetr.preprocess(frame, self.config["inputSize"]))
        detections = []
        for score, x1, y1, x2, y2 in rtdetr.decode(
            logits, boxes, width, height, self.config["threshold"], self.config["personClassId"],
        ):
            box2d = normalized_box(x1, y1, x2, y2, width, height)
            if box2d:
                detections.append({"confidence": round(score, 4), "box2d": box2d})
        detections = detections[:MAX_PERSONS]
        best = detections[0] if detections else None
        evidence = {
            "detector": "rtdetr_v2",
            "model": os.path.basename(self.model_path),
            "device": self.engine.device,
            "confidence": best["confidence"] if best else 0.0,
            "frameWidth": width,
            "frameHeight": height,
        }
        if best:
            evidence["box2d"] = best["box2d"]
        return VisionSample(best is not None, None, evidence, detections)


class PersonState:
    """Face present/lost → person_entered / person_lost after timed absence."""

    def __init__(self, episode_prefix: str = EPISODE_SESSION, lost_secs: float | None = None):
        self.present = False
        self.lost_secs = max(
            0.0,
            lost_secs if lost_secs is not None
            else float(os.environ.get("BUDDY_VISION_PERSON_LOST_SECS", "20")),
        )
        self.last_seen_at = None
        self.episode_prefix = episode_prefix
        self.episode_sequence = 0
        self.presence_episode_id = None

    def update(self, face_present: bool, at: float | None = None):
        current = time.monotonic() if at is None else at
        if face_present:
            self.last_seen_at = current
            if not self.present:
                self.present = True
                self.episode_sequence += 1
                self.presence_episode_id = f"anon-{self.episode_prefix}-{self.episode_sequence}"
                return ("person_entered", 200, self.presence_episode_id)
        elif self.present:
            if self.last_seen_at is not None and current - self.last_seen_at >= self.lost_secs:
                self.present = False
                presence_episode_id = self.presence_episode_id
                self.presence_episode_id = None
                # Detection loss/occlusion is not proof that the person left
                # the physical room. The brain records this as unknown.
                return ("person_lost", 120, presence_episode_id)
        return None


def box_iou(left: dict, right: dict) -> float:
    """Intersection-over-union in normalized image space."""
    x1 = max(left["x"], right["x"])
    y1 = max(left["y"], right["y"])
    x2 = min(left["x"] + left["width"], right["x"] + right["width"])
    y2 = min(left["y"] + left["height"], right["y"] + right["height"])
    intersection = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    union = left["width"] * left["height"] + right["width"] * right["height"] - intersection
    return intersection / union if union > 0 else 0.0


def safe_detection(value) -> dict | None:
    """Allowlist one anonymous detection; reject identity/landmarks.

    The only depth kept is the bounded, explicitly-labelled spatial ESTIMATE.
    """
    if not isinstance(value, dict) or not isinstance(value.get("box2d"), dict):
        return None
    raw_box = value["box2d"]
    fields = [raw_box.get(name) for name in ("x", "y", "width", "height")]
    if not all(type(item) in (int, float) and math.isfinite(item) for item in fields):
        return None
    x, y, width, height = (float(item) for item in fields)
    if (
        x < 0 or y < 0 or width <= 0 or height <= 0
        or x > 1 or y > 1 or width > 1 or height > 1
        or x + width > 1.000001 or y + height > 1.000001
    ):
        return None
    confidence = value.get("confidence", 0.8)
    if type(confidence) not in (int, float) or not math.isfinite(confidence):
        return None
    confidence = min(1.0, max(0.01, float(confidence)))
    eye_closed = value.get("eyeClosed")
    if type(eye_closed) not in (int, float) or not math.isfinite(eye_closed):
        eye_closed = None
    elif eye_closed < 0 or eye_closed > 1:
        eye_closed = None
    return {
        "box2d": {
            "x": round(x, 6),
            "y": round(y, 6),
            "width": round(width, 6),
            "height": round(height, 6),
        },
        "confidence": round(confidence, 4),
        "eyeClosed": round(float(eye_closed), 4) if eye_closed is not None else None,
        **({"spatial": spatial} if (spatial := safe_spatial(value.get("spatial"))) else {}),
    }


class AnonymousMultiTracker:
    """Bounded IoU continuity tracker; episodes are not biometric identities."""

    def __init__(
        self,
        episode_prefix: str = EPISODE_SESSION,
        max_persons: int = MAX_PERSONS,
        grace: int | None = None,
        lost_secs: float | None = None,
        iou_threshold: float = TRACK_IOU,
    ):
        self.episode_prefix = episode_prefix
        self.max_persons = min(8, max(1, int(max_persons)))
        # `grace` remains only as an explicit test/back-compat seam. Production
        # defaults to elapsed time so camera FPS cannot shorten the hysteresis.
        self.grace = max(1, int(grace)) if grace is not None else None
        self.lost_secs = max(
            0.0,
            lost_secs if lost_secs is not None
            else float(os.environ.get("BUDDY_VISION_PERSON_LOST_SECS", "20")),
        )
        self.iou_threshold = min(0.9, max(0.05, float(iou_threshold)))
        self.episode_sequence = 0
        self.tracks = {}

    @property
    def present(self) -> bool:
        """Keep inference armed while a track is inside its loss grace."""
        return bool(self.tracks)

    def update(self, raw_detections, at: float | None = None) -> dict:
        current = time.monotonic() if at is None else at
        detections = [
            detection
            for detection in (safe_detection(item) for item in (raw_detections or []))
            if detection is not None
        ]
        detections.sort(key=lambda item: (
            item["box2d"]["x"], item["box2d"]["y"],
            item["box2d"]["width"], item["box2d"]["height"],
        ))
        detections = detections[:self.max_persons]
        previous = sorted(self.tracks.values(), key=lambda item: item["episodeId"])
        candidates = []
        for track_index, track in enumerate(previous):
            for detection_index, detection in enumerate(detections):
                score = box_iou(track["box2d"], detection["box2d"])
                if score >= self.iou_threshold:
                    candidates.append((-score, track_index, detection_index))
        candidates.sort()
        used_tracks = set()
        used_detections = set()
        next_tracks = {}
        for _, track_index, detection_index in candidates:
            if track_index in used_tracks or detection_index in used_detections:
                continue
            track = previous[track_index]
            detection = detections[detection_index]
            used_tracks.add(track_index)
            used_detections.add(detection_index)
            refreshed = {
                **detection,
                "episodeId": track["episodeId"],
                "misses": 0,
                "lastSeenAt": current,
            }
            next_tracks[refreshed["episodeId"]] = refreshed

        entered = []
        for detection_index, detection in enumerate(detections):
            if detection_index in used_detections:
                continue
            self.episode_sequence += 1
            episode_id = f"anon-{self.episode_prefix}-{self.episode_sequence}"
            track = {
                **detection,
                "episodeId": episode_id,
                "misses": 0,
                "lastSeenAt": current,
            }
            next_tracks[episode_id] = track
            entered.append(track)

        lost = []
        for track_index, track in enumerate(previous):
            if track_index in used_tracks:
                continue
            missed = {**track, "misses": track["misses"] + 1}
            expired = (
                missed["misses"] >= self.grace
                if self.grace is not None
                else current - missed["lastSeenAt"] >= self.lost_secs
            )
            if expired or len(next_tracks) >= self.max_persons:
                lost.append(missed)
            else:
                next_tracks[missed["episodeId"]] = missed

        self.tracks = next_tracks
        visible = sorted(
            (track for track in next_tracks.values() if track["misses"] == 0),
            key=lambda item: (
                item["box2d"]["x"], item["box2d"]["y"], item["episodeId"],
            ),
        )
        return {"visible": visible, "entered": entered, "lost": lost}


def classify_presence_transitions(batch: dict, had_presence: bool, has_presence: bool) -> list:
    """Emit at most one human-facing arrival/loss; keep track changes internal."""
    transitions = []
    for index, track in enumerate(batch["entered"]):
        is_arrival = not had_presence and index == 0
        transitions.append((
            "person_entered" if is_arrival else "person_observed",
            200 if is_arrival else 80,
            track,
        ))
    for index, track in enumerate(batch["lost"]):
        is_total_loss = had_presence and not has_presence and index == 0
        transitions.append((
            "person_lost" if is_total_loss else "person_track_lost",
            120 if is_total_loss else 60,
            track,
        ))
    return transitions


def select_drowsy_track(visible_tracks: list, face_sample, person_tracking: bool):
    """Select blink evidence only when attribution to one episode is unambiguous."""
    if len(visible_tracks) == 1:
        track = dict(visible_tracks[0])
        if track.get("eyeClosed") is None and face_sample and len(face_sample.detections) == 1:
            track["eyeClosed"] = face_sample.detections[0].get("eyeClosed")
        return track
    if not person_tracking and face_sample and face_sample.present:
        return {
            "episodeId": None,
            "confidence": face_sample.evidence.get("confidence", 0.8),
            "box2d": face_sample.evidence.get("box2d"),
            "eyeClosed": face_sample.eye_closed,
        }
    return None


def detector_evidence_for(kind: str, person_sample: VisionSample, face_sample) -> dict:
    """Attribute drowsiness to the face detector, never to the presence backend."""
    sample = face_sample if kind == "drowsy" and face_sample else person_sample
    return {
        key: value
        for key, value in sample.evidence.items()
        if key in ("detector", "model", "frameWidth", "frameHeight")
    }


class CameraLivenessState:
    """Low-rate camera health transitions plus a refresh before brain-side TTL expiry."""

    def __init__(self, heartbeat_secs: float | None = None, failure_grace: int | None = None):
        self.heartbeat_secs = min(10.0, max(
            1.0,
            heartbeat_secs if heartbeat_secs is not None
            else float(os.environ.get("BUDDY_VISION_HEARTBEAT_SECS", "5")),
        ))
        self.failure_grace = max(
            1,
            failure_grace if failure_grace is not None
            else int(os.environ.get("BUDDY_VISION_CAMERA_FAILURE_GRACE", "3")),
        )
        self.available = False
        self.unavailable_announced = False
        self.failures = 0
        self.last_alive_at = None
        self.last_unavailable_at = None

    def update(self, success: bool, at: float | None = None):
        current = time.monotonic() if at is None else at
        if success:
            recovered = not self.available
            self.available = True
            self.unavailable_announced = False
            self.failures = 0
            self.last_unavailable_at = None
            if recovered or self.last_alive_at is None or current - self.last_alive_at >= self.heartbeat_secs:
                self.last_alive_at = current
                return ("camera_alive", 10)
            return None
        self.failures += 1
        if self.failures >= self.failure_grace and not self.unavailable_announced:
            self.available = False
            self.unavailable_announced = True
            self.last_unavailable_at = current
            return ("camera_unavailable", 180)
        if (
            self.unavailable_announced
            and self.last_unavailable_at is not None
            and current - self.last_unavailable_at >= self.heartbeat_secs
        ):
            self.last_unavailable_at = current
            return ("camera_unavailable", 180)
        return None


class MotionEventState:
    """Rate-limit motion keyframes while keeping the first change responsive."""

    def __init__(self, cooldown_secs: float | None = None):
        self.cooldown_secs = max(
            2.0,
            cooldown_secs if cooldown_secs is not None
            else float(os.environ.get("BUDDY_VISION_MOTION_EVENT_SECS", "8")),
        )
        self.last_emitted_at = float("-inf")

    def should_emit(self, moved: bool, at: float | None = None) -> bool:
        if not moved:
            return False
        current = time.monotonic() if at is None else at
        if current - self.last_emitted_at < self.cooldown_secs:
            return False
        self.last_emitted_at = current
        return True


class MotionGate:
    """Adaptive, darkness-aware motion measurement on grayscale frames."""

    def __init__(
        self,
        motion_threshold: float = MOTION_THRESH,
        min_luma: float = MOTION_MIN_LUMA,
        noise_window: int = MOTION_NOISE_WINDOW,
    ):
        self.motion_threshold = max(0.0, float(motion_threshold))
        self.min_luma = min(255.0, max(0.0, float(min_luma)))
        self.noise_scores = deque(maxlen=min(600, max(8, int(noise_window))))
        self.previous = None
        self.last_darkness_log_at = float("-inf")

    def update(self, gray, at: float | None = None) -> dict:
        current = time.monotonic() if at is None else at
        has_previous = self.previous is not None and self.previous.shape == gray.shape
        score = motion_score(self.previous, gray)
        mean_luma = float(np.mean(gray)) if gray.size else 0.0
        noise_floor = float(median(self.noise_scores)) if self.noise_scores else 0.0
        effective_threshold = max(self.motion_threshold, 2.5 * noise_floor)
        dark = mean_luma < self.min_luma
        moved = has_previous and not dark and score >= effective_threshold

        # Only stable/dark frames teach the rolling sensor floor; a detected
        # foreground change must not raise the threshold that is meant to catch it.
        if has_previous and not moved:
            self.noise_scores.append(score)
            noise_floor = float(median(self.noise_scores))
            effective_threshold = max(self.motion_threshold, 2.5 * noise_floor)

        log_darkness = dark and current - self.last_darkness_log_at >= 60.0
        if log_darkness:
            self.last_darkness_log_at = current
        self.previous = gray.copy()
        return {
            "moved": moved,
            "score": score,
            "meanLuma": mean_luma,
            "noiseFloor": noise_floor,
            "effectiveThreshold": effective_threshold,
            "dark": dark,
            "logDarkness": log_darkness,
        }


class DrowsyState:
    """Vigil pattern: eyes closed (eyeBlink blendshape ≥ thresh) for `secs` → drowsy.
    Re-arms when the eyes reopen (hysteresis). `eye_closed` is 0..1 or None (no face)."""

    def __init__(self):
        self.thresh = float(os.environ.get("BUDDY_VISION_BLINK", "0.5"))
        self.secs = float(os.environ.get("BUDDY_VISION_DROWSY_SECS", "2.0"))
        self.closed_since = None
        self.drowsy = False

    def update(self, eye_closed):
        if eye_closed is None:
            self.closed_since = None
            self.drowsy = False
            return None
        if eye_closed >= self.thresh:
            if self.closed_since is None:
                self.closed_since = time.time()
            elif not self.drowsy and (time.time() - self.closed_since) >= self.secs:
                self.drowsy = True
                return ("drowsy", 230)
        else:
            self.closed_since = None
            self.drowsy = False
        return None


def motion_score(prev, gray) -> float:
    if prev is None or prev.shape != gray.shape:
        return 0.0
    previous_blurred = cv2.GaussianBlur(prev, (5, 5), 0)
    current_blurred = cv2.GaussianBlur(gray, (5, 5), 0)
    changed = cv2.absdiff(previous_blurred, current_blurred) > MOTION_PIXEL_DIFF
    return float(np.mean(changed))


def parse_enabled_detectors() -> set[str]:
    return {
        item.strip().lower()
        for item in os.environ.get("BUDDY_VISION_DETECTORS", "person,drowsy").split(",")
        if item.strip()
    }


def parse_yolo_classes(value: str) -> list[int]:
    classes = []
    for raw in value.split(","):
        token = raw.strip()
        if not token:
            continue
        if not token.isdigit():
            print(f"[vision] ignoring non-numeric YOLO class '{token}' (use COCO ids; person=0)", file=sys.stderr)
            continue
        classes.append(int(token))
    return classes or [0]


def resolve_yolo_model() -> str:
    if YOLO_MODEL:
        return os.path.abspath(os.path.expanduser(YOLO_MODEL))
    here = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.expanduser("~/vision_tests/yolov8n.onnx"),
        os.path.expanduser("~/vision_tests/yolov8n.pt"),
        os.path.join(here, "models", "yolov8n.onnx"),
        os.path.join(here, "models", "yolov8n.pt"),
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return candidate
    return ""


def create_detectors(enabled: set[str]):
    person_enabled = "person" in enabled
    drowsy_enabled = "drowsy" in enabled
    if not person_enabled and not drowsy_enabled:
        print(f"[vision] no supported detectors enabled: {sorted(enabled)}", file=sys.stderr)
        sys.exit(1)

    backend = PERSON_BACKEND
    if backend in ("face", "mediapipe_face"):
        backend = "mediapipe"
    if backend not in ("mediapipe", "yolo", "rtdetr"):
        print(f"[vision] invalid BUDDY_VISION_PERSON_BACKEND={PERSON_BACKEND}; use mediapipe, yolo or rtdetr", file=sys.stderr)
        sys.exit(1)

    face_detector = None
    person_detector = None
    if drowsy_enabled or (person_enabled and backend == "mediapipe"):
        face_detector = MediaPipeFaceDetector(MODEL)
    if VISION_GPU and not (person_enabled and backend == "rtdetr"):
        print("[vision] CODEBUDDY_VISION_GPU ne s'applique qu'à BUDDY_VISION_PERSON_BACKEND=rtdetr ; CPU conservé", file=sys.stderr)
    if person_enabled:
        if backend == "yolo":
            person_detector = YoloPersonDetector(resolve_yolo_model())
        elif backend == "rtdetr":
            person_detector = RtDetrPersonDetector()
        else:
            person_detector = face_detector
    return backend, person_detector, face_detector


def main() -> None:
    bridge = Bridge(BRIDGE_URL, TOKEN)
    bridge.connect()
    enabled = parse_enabled_detectors()
    person = AnonymousMultiTracker() if "person" in enabled else None
    drowsy = DrowsyState() if "drowsy" in enabled else None
    liveness = CameraLivenessState()
    motion_events = MotionEventState()
    motion_gate = MotionGate()
    observation_secs = min(
        10.0,
        max(0.25, float(os.environ.get("BUDDY_VISION_OBSERVATION_SECS", "1"))),
    )
    last_observation_at = float("-inf")
    backend, person_detector, face_detector = create_detectors(enabled)
    identity_recognizer = None
    stable_identity_match = None
    identity_recheck_secs = 10.0
    identity_attempts = []
    identity_next_attempt_at = float("inf")
    identity_emitted = False
    identify_requested = os.environ.get(
        "BUDDY_VISION_IDENTIFY", ""
    ).strip().lower() == "true"
    if identify_requested and person is not None:
        # identity.py has no eager model dependency. InsightFace itself is
        # imported only on this explicit opt-in path, and failure leaves the
        # existing anonymous presence behavior untouched.
        from identity import InsightFaceIdentityRecognizer
        from identity import stable_identity_match as stable_match

        candidate = InsightFaceIdentityRecognizer()
        if not candidate.enrolled:
            print(
                "[vision] identity disabled: no enrolled identities in "
                "~/.codebuddy/vision-identities/embeddings.json",
                file=sys.stderr,
                flush=True,
            )
        elif candidate.prepare():
            identity_recognizer = candidate
            stable_identity_match = stable_match
            print(
                f"[vision] identity enabled (buffalo_l, "
                f"threshold={candidate.threshold:.2f})",
                flush=True,
            )

    cap = cv2.VideoCapture(CAMERA_INDEX)
    if not cap.isOpened():
        bridge.emit(
            "camera_unavailable",
            180,
            {"camera": CAMERA_NAME, "confidence": 1.0, "reason": "open_failed"},
        )
        print(f"[vision] cannot open camera index {CAMERA_INDEX}", file=sys.stderr)
        sys.exit(1)
    print(
        f"[vision] watching camera {CAMERA_INDEX} ({CAMERA_NAME}); "
        f"detectors={sorted(enabled)} person_backend={backend} max_persons={MAX_PERSONS}",
        flush=True,
    )

    interval = 1.0 / max(FPS, 0.5)
    while True:
        t0 = time.time()
        ok, frame = cap.read()
        if not ok:
            transition = liveness.update(False)
            if transition:
                bridge.emit(
                    transition[0],
                    transition[1],
                    {"camera": CAMERA_NAME, "confidence": 1.0},
                )
            time.sleep(0.5)
            continue
        height, width = frame.shape[:2]
        transition = liveness.update(True)
        if transition:
            bridge.emit(
                transition[0],
                transition[1],
                {
                    "camera": CAMERA_NAME,
                    "confidence": 1.0,
                    "frameWidth": width,
                    "frameHeight": height,
                },
            )
        gray = cv2.cvtColor(cv2.resize(frame, (160, 120)), cv2.COLOR_BGR2GRAY)
        motion = motion_gate.update(gray)
        score = motion["score"]
        moved = motion["moved"]
        if motion["logDarkness"]:
            print(
                f"[vision] darkness gate: meanLuma={motion['meanLuma']:.2f} "
                f"< minLuma={motion_gate.min_luma:.2f}; motion suppressed",
                flush=True,
            )
        if motion_events.should_emit(moved):
            keyframe = save_motion_keyframe(frame)
            if keyframe:
                payload = {
                    "camera": CAMERA_NAME,
                    "imagePath": keyframe,
                    "motionScore": round(score, 4),
                    "meanLuma": round(motion["meanLuma"], 2),
                    "noiseFloor": round(motion["noiseFloor"], 4),
                    "frameWidth": width,
                    "frameHeight": height,
                }
                bridge.emit("motion", 80, payload)
                log_event({"ts_ms": now_ms(), "kind": "motion", **payload})
        # Cheap gate: run inference on motion, or while a person is present (to
        # catch drowsiness even when they're sitting still).
        if moved or (person and person.present):
            face_sample = face_detector.detect(frame) if face_detector else None
            if person_detector is None:
                person_sample = VisionSample(False)
            elif person_detector is face_detector:
                person_sample = face_sample or VisionSample(False)
            else:
                person_sample = person_detector.detect(frame)

            presence_batch = {"visible": [], "entered": [], "lost": []}
            had_presence = person.present if person else False
            if person:
                presence_batch = person.update(person_sample.detections)
            visible_tracks = presence_batch["visible"]
            visible_count = len(visible_tracks)
            transitions = classify_presence_transitions(
                presence_batch,
                had_presence,
                person.present if person else False,
            )
            if identity_recognizer is not None:
                if not had_presence and person.present:
                    identity_attempts = []
                    identity_next_attempt_at = t0
                    identity_emitted = False
                elif had_presence and not person.present:
                    identity_attempts = []
                    identity_next_attempt_at = float("inf")
                    identity_emitted = False
            if drowsy:
                # With multiple faces, attributing a blink to one anonymous
                # episode is ambiguous. Reset instead of guessing.
                drowsy_track = select_drowsy_track(
                    visible_tracks,
                    face_sample,
                    person is not None,
                )
                eye_closed = drowsy_track.get("eyeClosed") if drowsy_track else None
                t = drowsy.update(eye_closed)
                if t and drowsy_track:
                    transitions.append((t[0], t[1], drowsy_track))

            keyframe = save_keyframe(frame) if transitions else None
            detector_evidence = detector_evidence_for(
                "person_observed",
                person_sample,
                face_sample,
            )
            for kind, salience, track in transitions:
                event_detector_evidence = detector_evidence_for(
                    kind,
                    person_sample,
                    face_sample,
                )
                payload = {
                    "camera": CAMERA_NAME,
                    "confidence": track["confidence"],
                    **event_detector_evidence,
                }
                if track.get("episodeId"):
                    payload["presenceEpisodeId"] = track["episodeId"]
                if person is not None:
                    payload["occupancyCount"] = visible_count
                if kind == "person_entered" and identity_recognizer is not None:
                    # Lets the brain wait for the local identity result before
                    # selecting a named arrival opener. Absent when identity is
                    # disabled, preserving the anonymous path byte-for-byte.
                    payload["identityPending"] = True
                if keyframe:
                    payload["imagePath"] = keyframe
                if kind not in ("person_lost", "person_track_lost") and track.get("box2d"):
                    payload["box2d"] = track["box2d"]
                if kind not in ("person_lost", "person_track_lost") and track.get("spatial"):
                    payload["spatial"] = track["spatial"]
                if kind == "drowsy" and track.get("eyeClosed") is not None:
                    payload["eyeClosed"] = track["eyeClosed"]
                bridge.emit(kind, salience, payload)
                log_event({"ts_ms": now_ms(), "kind": kind, **payload})
                print(f"[vision] event {kind} → bridge", flush=True)

            if (
                identity_recognizer is not None
                and not identity_emitted
                and visible_count > 0
                and t0 >= identity_next_attempt_at
            ):
                boxes = [
                    track["box2d"]
                    for track in visible_tracks
                    if track.get("box2d")
                ]
                identity_match = identity_recognizer.identify(frame, boxes)
                if identity_recognizer.embedder.disabled:
                    # Fail open: resume the anonymous pipeline without emitting
                    # a misleading "unknown" identity.
                    identity_recognizer = None
                    identity_attempts = []
                    identity_next_attempt_at = float("inf")
                else:
                    identity_attempts.append(identity_match)
                    stable = stable_identity_match(identity_attempts, 2)
                    identity_payload = None
                    if stable is not None:
                        identity_payload = {
                            "name": stable.name,
                            "similarity": round(stable.similarity, 4),
                        }
                    elif len(identity_attempts) >= 3:
                        identity_payload = {"name": "unknown"}
                    if identity_payload is not None:
                        identity_payload.update({
                            "camera": CAMERA_NAME,
                            "occupancyCount": visible_count,
                        })
                        bridge.emit("person_identified", 180, identity_payload)
                        log_event({
                            "ts_ms": now_ms(),
                            "kind": "person_identified",
                            **identity_payload,
                        })
                        print(
                            f"[vision] event person_identified "
                            f"({identity_payload['name']}) → bridge",
                            flush=True,
                        )
                        identity_emitted = True
                        identity_next_attempt_at = float("inf")
                    else:
                        # A threshold match gets one immediate confirmation
                        # frame. Under-threshold/no-face attempts are retried at
                        # the low-rate interval while presence continues.
                        identity_next_attempt_at = (
                            t0 if identity_match is not None
                            else t0 + identity_recheck_secs
                        )

            if presence_batch["entered"] and visible_count > 0:
                last_observation_at = t0
            observation_due = visible_count > 0 and t0 - last_observation_at >= observation_secs
            refresh_tracks = observation_due and not presence_batch["entered"]
            if refresh_tracks:
                last_observation_at = t0
                for track in visible_tracks:
                    payload = {
                        "camera": CAMERA_NAME,
                        "presenceEpisodeId": track["episodeId"],
                        "confidence": track["confidence"],
                        "occupancyCount": visible_count,
                        "box2d": track["box2d"],
                        **detector_evidence,
                    }
                    if track.get("spatial"):
                        payload["spatial"] = track["spatial"]
                    bridge.emit("person_observed", 20, payload)

            emit_aggregate = person is not None and (bool(transitions) or refresh_tracks)
            if emit_aggregate:
                aggregate_confidence = min(
                    (track["confidence"] for track in visible_tracks),
                    default=0.0,
                )
                aggregate_payload = {
                    "camera": CAMERA_NAME,
                    "occupancyCount": visible_count,
                    "visiblePersonCount": visible_count,
                    "confidence": aggregate_confidence,
                    **detector_evidence,
                }
                # The aggregate is emitted last so it deterministically repairs
                # occupancy after any per-track loss in the same frame.
                bridge.emit("people_observed", 20, aggregate_payload)
                log_event({"ts_ms": now_ms(), "kind": "people_observed", **aggregate_payload})
        dt = time.time() - t0
        if dt < interval:
            time.sleep(interval - dt)


if __name__ == "__main__":
    main()
