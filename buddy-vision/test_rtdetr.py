"""Tests du détecteur RT-DETRv2 : ONNX Runtime factice, sauf la classe marquée GPU."""
import json
import os
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

import bench_detectors
import rtdetr
import watch

CONFIG = rtdetr.load_config(env={"CODEBUDDY_HOME": os.path.join(tempfile.gettempdir(), "absent-cb")})


def outputs():
    """Deux requêtes « personne » (classe 0) et une autre classe, en logits."""
    logits = np.full((1, 4, 80), -20.0, dtype=np.float32)
    logits[0, 0, 0] = 1.0    # personne 0,731
    logits[0, 1, 16] = 4.0   # autre classe
    logits[0, 2, 0] = 3.0    # personne 0,953
    logits[0, 3, 0] = -1.0   # personne 0,269, sous le seuil
    boxes = np.array([[[0.25, 0.5, 0.2, 0.4], [0.5, 0.5, 0.1, 0.1],
                       [0.75, 0.5, 0.2, 0.4], [0.5, 0.5, 0.5, 0.5]]], dtype=np.float32)
    return logits, boxes


class FakeOrt:
    """Journalise les sessions ; `cuda` dit ce que la bibliothèque sait faire."""

    class SessionOptions:
        log_severity_level = 2

    def __init__(self, cuda=True, cuda_session=True, fail_run_after=None):
        self.cuda, self.cuda_session, self.fail_run_after = cuda, cuda_session, fail_run_after
        self.sessions = []

    def get_available_providers(self):
        return (["CUDAExecutionProvider"] if self.cuda else []) + ["CPUExecutionProvider"]

    def preload_dlls(self):
        pass

    def InferenceSession(self, path, sess_options=None, providers=None):
        owner = self
        names = [p[0] if isinstance(p, tuple) else p for p in providers]
        if names[0] == "CUDAExecutionProvider" and not self.cuda_session:
            names = ["CPUExecutionProvider"]  # repli silencieux d'ONNX Runtime

        class Session:
            runs = 0

            def get_providers(self):
                return names

            def run(self, _outputs, _inputs):
                self.runs += 1
                limit = owner.fail_run_after
                if names[0] == "CUDAExecutionProvider" and limit is not None and self.runs > limit:
                    raise RuntimeError("CUDA error: out of memory")
                return list(outputs())

        self.sessions.append(names[0])
        return Session()


def smi(free=8000):
    return lambda: f"0, {free}\n"


FRAME = np.zeros((480, 640, 3), dtype=np.uint8)


class PrePostTests(unittest.TestCase):
    def test_preprocess_is_rgb_unit_range_nchw(self):
        frame = np.zeros((480, 640, 3), dtype=np.uint8)
        frame[:, :, 0] = 255  # bleu en BGR
        tensor = rtdetr.preprocess(frame, 640)
        self.assertEqual(tensor.shape, (1, 3, 640, 640))
        self.assertEqual(tensor.dtype, np.float32)
        self.assertEqual((tensor[0, 0].max(), tensor[0, 2].min()), (0.0, 1.0))

    def test_decode_keeps_persons_above_threshold_sorted(self):
        found = rtdetr.decode(*outputs(), width=640, height=480, threshold=0.35, class_id=0)
        self.assertEqual([round(item[0], 3) for item in found], [0.953, 0.731])
        np.testing.assert_allclose(found[0][1:], (416.0, 144.0, 544.0, 336.0), atol=1e-3)


class ConfigTests(unittest.TestCase):
    def test_user_override_is_validated_field_by_field(self):
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "vision-rtdetr.json"), "w", encoding="utf-8") as handle:
                json.dump({"threshold": 0.6, "gpuMemLimitMb": "beaucoup", "inconnu": 1}, handle)
            config = rtdetr.load_config(env={"CODEBUDDY_HOME": home})
        self.assertEqual(config["threshold"], 0.6)
        self.assertEqual(config["gpuMemLimitMb"], CONFIG["gpuMemLimitMb"])
        self.assertNotIn("inconnu", config)
        self.assertEqual(config["modelPath"], os.path.join(home, "vision", "models", "rtdetr_v2_r18vd.onnx"))


class DeviceTests(unittest.TestCase):
    def build(self, ort, gpu, query=None, free=8000):
        messages = []
        engine = rtdetr.RtDetrOnnx("m.onnx", CONFIG, gpu, ort=ort,
                                   smi=query or smi(free), log=messages.append)
        return engine, messages

    def test_without_request_no_probe_and_cpu_only(self):
        def forbidden():
            raise AssertionError("nvidia-smi appelé sans demande")

        ort = FakeOrt()
        engine, messages = self.build(ort, False, query=forbidden)
        self.assertEqual((engine.device, ort.sessions, messages), ("cpu", ["CPUExecutionProvider"], []))

    def test_gpu_admitted(self):
        ort = FakeOrt()
        engine, messages = self.build(ort, True)
        self.assertEqual((engine.device, ort.sessions), ("cuda", ["CUDAExecutionProvider"]))
        self.assertIn("CUDA", messages[0])

    def test_every_refusal_falls_back_to_cpu_with_reason(self):
        def missing():
            raise FileNotFoundError("nvidia-smi")

        cases = [
            (FakeOrt(), missing, 8000, "nvidia-smi"),
            (FakeOrt(), None, 200, "VRAM libre"),
            (FakeOrt(cuda=False), None, 8000, "sans CUDAExecutionProvider"),
            (FakeOrt(cuda_session=False), None, 8000, "session CUDA refusée"),
            (FakeOrt(fail_run_after=0), None, 8000, "out of memory"),
        ]
        for ort, query, free, reason in cases:
            with self.subTest(reason=reason):
                engine, messages = self.build(ort, True, query=query, free=free)
                self.assertEqual(engine.device, "cpu")
                self.assertEqual(ort.sessions[-1], "CPUExecutionProvider")
                self.assertIn(reason, messages[0])

    def test_failure_during_inference_switches_to_cpu_once(self):
        ort = FakeOrt(fail_run_after=1)  # l'échauffement passe, l'image suivante échoue
        engine, messages = self.build(ort, True)
        self.assertEqual(engine.device, "cuda")
        first = engine.run(rtdetr.preprocess(FRAME, 640))
        engine.run(rtdetr.preprocess(FRAME, 640))
        np.testing.assert_array_equal(first[0], outputs()[0])
        self.assertEqual(engine.device, "cpu")
        self.assertEqual(ort.sessions, ["CUDAExecutionProvider", "CPUExecutionProvider"])
        self.assertEqual(sum("repli" in message for message in messages), 1)


class WatchBackendTests(unittest.TestCase):
    def test_default_backend_never_builds_rtdetr(self):
        with (patch.object(watch, "PERSON_BACKEND", "mediapipe"),
              patch.object(watch, "MediaPipeFaceDetector") as face,
              patch.object(watch, "RtDetrPersonDetector") as detector):
            self.assertEqual(watch.create_detectors({"person"}),
                             ("mediapipe", face.return_value, face.return_value))
            detector.assert_not_called()

    def test_rtdetr_backend_keeps_face_detector_for_drowsiness(self):
        with (patch.object(watch, "PERSON_BACKEND", "rtdetr"),
              patch.object(watch, "MediaPipeFaceDetector") as face,
              patch.object(watch, "RtDetrPersonDetector") as detector):
            self.assertEqual(watch.create_detectors({"person", "drowsy"}),
                             ("rtdetr", detector.return_value, face.return_value))
            self.assertEqual(watch.create_detectors({"person"}),
                             ("rtdetr", detector.return_value, None))

    def test_detector_returns_bounded_anonymous_presence(self):
        detector = watch.RtDetrPersonDetector.__new__(watch.RtDetrPersonDetector)
        detector.config, detector.model_path = CONFIG, "/m.onnx"
        detector.engine = rtdetr.RtDetrOnnx("/m.onnx", CONFIG, False, ort=FakeOrt())
        with patch.object(watch, "MAX_PERSONS", 1):
            sample = detector.detect(FRAME)
        self.assertTrue(sample.present)
        self.assertEqual(sample.evidence["detector"], "rtdetr_v2")
        self.assertEqual(sample.detections, [{
            "confidence": 0.9526, "box2d": {"x": 0.65, "y": 0.3, "width": 0.2, "height": 0.4}}])


@unittest.skipUnless(os.environ.get("BUDDY_VISION_TEST_RTDETR_MODEL"),
                     "GPU réel : définir BUDDY_VISION_TEST_RTDETR_MODEL (modèle ONNX)")
class RealGpuTests(unittest.TestCase):
    def test_cuda_matches_cpu(self):
        try:
            import onnxruntime
        except ImportError:
            self.skipTest("onnxruntime absent")
        if "CUDAExecutionProvider" not in onnxruntime.get_available_providers():
            self.skipTest("onnxruntime sans CUDA")
        model = os.environ["BUDDY_VISION_TEST_RTDETR_MODEL"]
        gpu = rtdetr.RtDetrOnnx(model, CONFIG, True)
        if gpu.device != "cuda":
            self.skipTest("carte NVIDIA indisponible")
        cpu = rtdetr.RtDetrOnnx(model, CONFIG, False)
        tensors = [rtdetr.preprocess(frame, CONFIG["inputSize"]) for frame in bench_detectors.scenes()]
        left, right = ([engine.run(tensor) for tensor in tensors] for engine in (cpu, gpu))
        gap = bench_detectors.matched_gap(*(
            np.concatenate([item[index] for item in side]) for side in (left, right) for index in (0, 1)
        ))
        self.assertEqual(gpu.device, "cuda")
        self.assertGreater(gap["boxesCompared"], 20)
        self.assertEqual(gap["unmatched"], 0)
        self.assertLess(gap["maxScoreDelta"], 0.01)
        self.assertLess(gap["maxBoxDeltaPx640"], 1.0)


class MatchingTests(unittest.TestCase):
    def test_reordered_queries_match_and_a_moved_box_does_not(self):
        logits, boxes = outputs()
        order = [2, 0, 3, 1]
        same = bench_detectors.matched_gap(logits, boxes, logits[:, order], boxes[:, order])
        self.assertEqual((same["unmatched"], same["maxScoreDelta"], same["maxBoxDeltaPx640"]), (0, 0.0, 0.0))
        moved = boxes.copy()
        moved[0, 2, 0] += 0.1
        self.assertGreater(bench_detectors.matched_gap(logits, boxes, logits, moved)["unmatched"], 0)


if __name__ == "__main__":
    unittest.main()
