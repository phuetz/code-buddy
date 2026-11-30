"""Démarre l'application amont telle quelle, avec son injection publique robot=."""
import argparse
import json
import os
from pathlib import Path
import signal
import sys
import threading
from urllib.parse import urlsplit


def main():
    config = json.loads(Path(os.environ["CODEBUDDY_REACHY_CONFIG"]).read_text())
    url = urlsplit(config["realtimeUrl"])
    if url.scheme != "ws" or url.hostname != "127.0.0.1" or url.username or url.password or url.fragment:
        raise ValueError("Realtime doit rester en ws://127.0.0.1")
    root = Path(__file__).resolve().parents[2]
    run_dir = Path(config["runDir"])
    profile = run_dir / "profiles" / "lisa"
    profile.mkdir(parents=True)
    profile.joinpath("profile.md").write_text(
        '+++\nschema_version = 1\ndefault_tools = ["code_buddy", "idle_do_nothing"]\n+++\n\n' + config["prompt"])
    os.environ.update({
        "REACHY_MINI_SKIP_DOTENV": "true", "HF_REALTIME_CONNECTION_MODE": "local",
        "HF_REALTIME_WS_URL": config["realtimeUrl"], "REALTIME_TRANSCRIPTION_LANGUAGE": config["transcriptionLanguage"],
        "REACHY_MINI_CUSTOM_PROFILE": "lisa", "REACHY_MINI_CAMERA_ENABLED": "false",
        "REACHY_MINI_EXTERNAL_PROFILES_DIRECTORY": str(profile.parent),
        "REACHY_MINI_EXTERNAL_TOOLS_DIRECTORY": str(root / "scripts/reachy/tools"),
        "REACHY_MINI_INSTANCE_PATH": str(run_dir / "instance"),
        "HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1",
        "HF_HOME": str(run_dir / "home/.cache/huggingface"),
        # Le banc à blanc ne télécharge aucun poids ; le moteur local assure son VAD.
        "LOCAL_VAD_ENABLED": "false", "LOCAL_BARGE_IN_ENABLED": "false",
    })
    sys.path.insert(0, str(root / "vendor/reachy-conversation/src"))
    from pc_robot import PcRobot
    from reachy_mini_conversation_app.main import run

    robot = PcRobot(config["inputNode"], config["outputNode"])
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    try:
        run(argparse.Namespace(no_camera=True, ui=False, debug=False, robot_name=None),
            robot=robot, app_stop_event=stop, instance_path=str(run_dir / "instance"))
    finally:
        robot.media.close()


if __name__ == "__main__":
    main()
