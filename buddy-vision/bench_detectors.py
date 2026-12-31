#!/usr/bin/env python3
"""Mesure les détecteurs de watch.py sur des images synthétiques (aucune personne réelle).

    python bench_detectors.py --backend rtdetr [--frames 200] [--dump sortie.npz]
    CODEBUDDY_VISION_GPU=true python bench_detectors.py --backend rtdetr --dump gpu.npz
    python bench_detectors.py --compare cpu.npz gpu.npz
"""
import argparse
import json
import os
import sys
import time

sys.modules.setdefault("sounddevice", None)  # mediapipe ouvrirait sinon la carte son

import cv2
import numpy as np


def scenes(width: int = 640, height: int = 480):
    """Six scènes dessinées, reproductibles : objets, bruit, silhouette de mannequin."""
    rng = np.random.default_rng(20261202)
    frames = []
    for index in range(6):
        frame = np.full((height, width, 3), 40 + 30 * index, dtype=np.uint8)
        frame += rng.integers(0, 12, frame.shape, dtype=np.uint8)
        cv2.rectangle(frame, (40 + 20 * index, 300), (220 + 20 * index, 440), (30, 90, 160), -1)
        cv2.circle(frame, (500 - 30 * index, 120), 50, (60, 200, 240), -1)
        if index >= 3:  # silhouette schématique
            x, skin, cloth = 250 + 40 * (index - 3), (140, 170, 215), (90, 60, 40)
            cv2.ellipse(frame, (x, 110), (34, 42), 0, 0, 360, skin, -1)
            cv2.rectangle(frame, (x - 55, 155), (x + 55, 300), cloth, -1)
            cv2.line(frame, (x - 55, 170), (x - 100, 290), cloth, 26)
            cv2.line(frame, (x + 55, 170), (x + 100, 290), cloth, 26)
            cv2.line(frame, (x - 25, 300), (x - 35, 460), (50, 40, 30), 34)
            cv2.line(frame, (x + 25, 300), (x + 35, 460), (50, 40, 30), 34)
        frames.append(frame)
    return frames


def matched_gap(logits_a, boxes_a, logits_b, boxes_b, floor: float = 0.2, tolerance_px: float = 8.0) -> dict:
    """Écart entre deux sorties RT-DETR, requêtes appariées par leur boîte.

    L'ordre des 300 requêtes vient d'un tri de scores presque égaux : il change
    d'un périphérique à l'autre. Comparer indice par indice serait donc faux.
    """
    sigmoid = lambda value: 1.0 / (1.0 + np.exp(-value))
    sides = ((sigmoid(logits_a), boxes_a), (sigmoid(logits_b), boxes_b))
    compared, unmatched, score_gap, box_gap = 0, 0, 0.0, 0.0
    for (scores, boxes), (other_scores, other_boxes) in (sides, sides[::-1]):
        for image in range(len(scores)):
            for query in np.nonzero(scores[image].max(1) >= floor)[0]:
                label = scores[image, query].argmax()
                distance = np.abs(other_boxes[image] - boxes[image, query]).max(1) * 640
                near = np.nonzero(distance < tolerance_px)[0]
                compared += 1
                if not len(near):
                    unmatched += 1
                    continue
                gaps = np.abs(other_scores[image, near, label] - scores[image, query, label])
                score_gap = max(score_gap, float(gaps.min()))
                box_gap = max(box_gap, float(distance[near[gaps.argmin()]]))
    return {"floor": floor, "boxesCompared": compared, "unmatched": unmatched,
            "maxScoreDelta": round(score_gap, 5), "maxBoxDeltaPx640": round(box_gap, 3)}


def compare(left_path: str, right_path: str) -> dict:
    left, right = np.load(left_path), np.load(right_path)
    result = matched_gap(left["logits"], left["boxes"], right["logits"], right["boxes"])
    result["sameDetections"] = left["detections"].item() == right["detections"].item()
    result["detections"] = json.loads(left["detections"].item())
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=("mediapipe", "rtdetr"), default="rtdetr")
    parser.add_argument("--frames", type=int, default=200)
    parser.add_argument("--dump")
    parser.add_argument("--image", action="append", default=[],
                        help="image locale ajoutée aux scènes (non versionnée)")
    parser.add_argument("--compare", nargs=2)
    args = parser.parse_args()
    if args.compare:
        print(json.dumps(compare(*args.compare), indent=2))
        return
    import watch

    started = time.perf_counter()
    if args.backend == "rtdetr":
        detector = watch.RtDetrPersonDetector()
    else:
        detector = watch.MediaPipeFaceDetector(os.environ.get("BENCH_FACE_MODEL", watch.MODEL))
    frames = scenes() + [cv2.resize(cv2.imread(path), (640, 480)) for path in args.image]
    detector.detect(frames[0])
    first_ms = (time.perf_counter() - started) * 1000
    timings = []
    cpu_started, wall_started = time.process_time(), time.perf_counter()
    for index in range(args.frames):
        begin = time.perf_counter()
        detector.detect(frames[index % len(frames)])
        timings.append((time.perf_counter() - begin) * 1000)
    wall = time.perf_counter() - wall_started
    cores = (time.process_time() - cpu_started) / wall
    summary = {
        "backend": args.backend,
        "device": getattr(getattr(detector, "engine", None), "device", "cpu"),
        "frames": args.frames,
        "loadAndFirstMs": round(first_ms, 1),
        "p50Ms": round(float(np.percentile(timings, 50)), 2),
        "p95Ms": round(float(np.percentile(timings, 95)), 2),
        "framesPerSecond": round(args.frames / wall, 1),
        "cpuCoresBusy": round(cores, 2),
    }
    if args.dump and args.backend == "rtdetr":
        import rtdetr

        raw = [detector.engine.run(rtdetr.preprocess(f, detector.config["inputSize"])) for f in frames]
        detections = [detector.detect(f).detections for f in frames]
        rounded = [[{"confidence": round(d["confidence"], 2),
                     "box2d": {k: round(v, 2) for k, v in d["box2d"].items()}} for d in item]
                   for item in detections]
        np.savez(args.dump, logits=np.concatenate([r[0] for r in raw]),
                 boxes=np.concatenate([r[1] for r in raw]), detections=json.dumps(rounded))
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
