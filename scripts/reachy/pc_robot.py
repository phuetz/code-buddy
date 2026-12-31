"""Adaptateur PC Linux sans SDK matériel du robot."""
import logging
import re
import select
import subprocess
from types import SimpleNamespace

import numpy as np

logger = logging.getLogger(__name__)
PROPERTIES = "node.dont-fallback=true node.dont-reconnect=true node.dont-move=true"


def audio_command(target, recording, *, devices=False):
    suffix = "mic" if recording else "out"
    pattern = r"[A-Za-z0-9_][A-Za-z0-9_.:-]*" if devices else r"cb-voice-bench-[a-f0-9]+-" + suffix
    if not re.fullmatch(pattern, target):
        raise ValueError("Nom de nœud PipeWire invalide pour ce mode audio")
    # pw-cat utilise 0 pour la connexion par défaut. Exiger des noms de nœuds en mode matériel.
    if devices and (target.isdecimal() or target == "default"):
        raise ValueError("Renseigner un nom explicite de nœud PipeWire")
    return ["pw-record" if recording else "pw-play", "--target", target,
            "--rate", "16000", "--channels", "1", "--format", "s16" if recording else "f32",
            "--latency", "20ms", "--properties", PROPERTIES + " node.name=" + target + "-client", "-"]


class PcMedia:
    """Contrat média public consommé par LocalStream, sans caméra ni sortie implicite."""

    def __init__(self, source, sink, *, devices=False):
        self.record_command = audio_command(source, True, devices=devices)
        self.play_command = audio_command(sink, False, devices=devices)
        self.recorder = self.player = None
        self.audio = self

    def start_recording(self):
        self.recorder = subprocess.Popen(self.record_command, stdout=subprocess.PIPE)

    def start_playing(self):
        self.player = subprocess.Popen(self.play_command, stdin=subprocess.PIPE)
        print("CODEBUDDY_REACHY_READY", flush=True)

    def get_input_audio_samplerate(self):
        return 16000

    def get_audio_sample(self):
        child = self.recorder
        if child is None:
            return None
        if child.poll() is not None:
            raise RuntimeError("La capture PipeWire s'est arrêtée")
        if not select.select([child.stdout], [], [], 0.02)[0]:
            return None
        block = child.stdout.read1(640)
        return np.frombuffer(block, dtype="<i2").copy() if block else None

    def push_audio_sample(self, samples):
        self.player.stdin.write(np.asarray(samples, dtype="<f4").tobytes())
        self.player.stdin.flush()

    @staticmethod
    def _stop(child):
        if child is None:
            return
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=2)
        for stream in (child.stdin, child.stdout):
            if stream:
                stream.close()

    def stop_recording(self):
        child, self.recorder = self.recorder, None
        self._stop(child)

    def stop_playing(self):
        child, self.player = self.player, None
        self._stop(child)

    def clear_player(self):
        self.stop_playing()
        self.start_playing()

    def close(self):
        self.stop_recording()
        self.stop_playing()


class PcRobot:
    """Simulation sans daemon ; les mouvements sont ignorés et journalisés une fois."""

    def __init__(self, source, sink, *, devices=False):
        self.media = PcMedia(source, sink, devices=devices)
        self.client = SimpleNamespace(disconnect=self.media.close, get_status=self._status)
        self._logged = set()

    @staticmethod
    def _status(*, wait=False):
        return SimpleNamespace(hardware_id=None)

    def _motion(self, operation):
        if operation not in self._logged:
            logger.info("Sans robot : %s ignoré (no-op)", operation)
            self._logged.add(operation)

    def get_current_head_pose(self):
        return np.eye(4)

    def get_current_joint_positions(self):
        return [], [0.0, 0.0]

    def get_tracked_face(self, wait=False):
        return SimpleNamespace(detected=False)

    def set_target(self, **kwargs):
        self._motion("set_target")

    def enable_wobbling(self):
        self._motion("enable_wobbling")

    def disable_wobbling(self):
        self._motion("disable_wobbling")
