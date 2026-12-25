"""Gardes réelles de la distribution Python et des nœuds audio."""
import asyncio
import http.server
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
os.environ.update(REACHY_MINI_SKIP_DOTENV='true', HF_REALTIME_CONNECTION_MODE='local')
sys.path[:0] = [str(ROOT / 'vendor/reachy-conversation/src'), str(ROOT / 'scripts/reachy')]
from reachy_mini_conversation_app.config import config, get_hf_connection_selection
from reachy_mini_conversation_app.tools import core_tools
from pc_robot import audio_command, PcRobot


class ReachyPolicy(unittest.TestCase):
    def test_refuse_cloud_and_external_audio_even_after_runtime_setting_change(self):
        for mode, url in [('deployed', ''), ('local', 'ws://example.test/v1/realtime'),
                          ('local', 'ws://127.0.0.1@example.test/')]:
            with patch.object(config, 'HF_REALTIME_CONNECTION_MODE', mode), patch.object(config, 'HF_REALTIME_WS_URL', url):
                with self.assertRaises(RuntimeError):
                    get_hf_connection_selection()

    def test_local_audio_remains_supported(self):
        with patch.object(config, 'HF_REALTIME_WS_URL', 'ws://127.0.0.1:8765/v1/realtime'):
            self.assertTrue(get_hf_connection_selection().has_target)

    def test_hosted_requires_both_opt_in_and_dedicated_token(self):
        with patch.object(config, 'HF_REALTIME_CONNECTION_MODE', 'deployed'):
            for opt_in, token in [('false', 'fixture'), ('true', ' ')]:
                with patch.dict(os.environ, {'CODEBUDDY_REACHY_ALLOW_HOSTED': opt_in}), patch.object(config, 'HF_TOKEN', token):
                    with self.assertRaises(RuntimeError):
                        get_hf_connection_selection()

    def test_allocator_uses_hosted_route_with_no_robot_and_requires_tls(self):
        import httpx
        from reachy_mini_conversation_app.huggingface_realtime import HuggingFaceRealtimeHandler

        async def run():
            robot = PcRobot('cb-voice-bench-abcd-mic', 'cb-voice-bench-abcd-out')
            handler = HuggingFaceRealtimeHandler(SimpleNamespace(reachy_mini=robot))
            calls = []
            connect_url = 'wss://backend.invalid/v1/realtime?session=fixture'

            def allocate(request):
                calls.append(request)
                return httpx.Response(200, json={'connect_url': connect_url})

            transport = httpx.MockTransport(allocate)
            allocator = httpx.AsyncClient(transport=transport)
            with (
                patch.dict(os.environ, {'CODEBUDDY_REACHY_ALLOW_HOSTED': 'true'}),
                patch.object(config, 'HF_REALTIME_CONNECTION_MODE', 'deployed'),
                patch.object(config, 'HF_TOKEN', 'fixture'),
                patch.object(httpx, 'AsyncClient', return_value=allocator),
            ):
                client = await handler._build_realtime_client()
                try:
                    self.assertEqual(str(client.websocket_base_url), 'wss://backend.invalid/v1')
                    self.assertEqual(handler._realtime_connect_query, {'session': 'fixture'})
                    self.assertEqual(calls[0].method, 'POST')
                    self.assertEqual(str(calls[0].url), config.HF_REALTIME_SESSION_URL)
                    self.assertEqual(calls[0].headers['X-Reachy-Mini-Authorization'], 'Bearer fixture')
                    self.assertEqual(json.loads(calls[0].content), {})
                finally:
                    await client.close()

            connect_url = 'ws://backend.invalid/v1/realtime'
            allocator = httpx.AsyncClient(transport=transport)
            with (
                patch.dict(os.environ, {'CODEBUDDY_REACHY_ALLOW_HOSTED': 'true'}),
                patch.object(config, 'HF_REALTIME_CONNECTION_MODE', 'deployed'),
                patch.object(config, 'HF_TOKEN', 'fixture'),
                patch.object(httpx, 'AsyncClient', return_value=allocator),
            ):
                with self.assertRaisesRegex(ValueError, 'TLS'):
                    await handler._build_realtime_client()

        asyncio.run(run())

    def test_disabled_tools_cannot_return_via_another_profile(self):
        with patch.object(core_tools, 'read_profile_tool_names', return_value=['dance', 'play_emotion', 'stop_dance', 'stop_emotion', 'idle_do_nothing']):
            self.assertEqual(core_tools._read_profile_tool_names(None), ['idle_do_nothing', 'task_status', 'task_cancel'])

    def test_no_forbidden_dependency_installed(self):
        for module in ['reachy_mini_dances_library', 'reachy_mini_motor_controller']:
            self.assertIsNone(importlib.util.find_spec(module))

    def test_hardware_and_default_devices_are_refused(self):
        for target in ['default', 'BRIO', 'Code Buddy AEC playback', 'cb-voice-bench-abcd-out;id']:
            with self.assertRaises(ValueError):
                audio_command(target, False)
        self.assertIn('alsa_input.usb-mic', audio_command('alsa_input.usb-mic', True, devices=True))
        for target in ['default', '0', '123', '--help', 'mic;id']:
            with self.assertRaises(ValueError):
                audio_command(target, True, devices=True)

    def test_upstream_voice_loop_and_lock_remain_byte_identical(self):
        import hashlib
        root = ROOT / 'vendor/reachy-conversation'
        manifest = {row['path']: row['sha256'] for row in json.loads((root / 'UPSTREAM.json').read_text())['files']}
        for name in ['uv.lock', 'LICENSE', 'src/reachy_mini_conversation_app/audio/local_vad.py',
                     'src/reachy_mini_conversation_app/console.py', 'src/reachy_mini_conversation_app/mcp_client.py']:
            self.assertEqual(hashlib.sha256((root / name).read_bytes()).hexdigest(), manifest[name])


class FakeBuddy(http.server.BaseHTTPRequestHandler):
    calls = []

    def log_message(self, *args):
        pass

    def _reply(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        name = self.path.rsplit('/', 1)[-1]
        self._reply({'name': name, 'description': 'Lire ' + name,
                     'parameters': {'type': 'object', 'properties': {'path': {'type': 'string'}}, 'required': ['path']}})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        FakeBuddy.calls.append((self.path, body))
        self._reply({'success': True, 'output': 'ok'})


class CodeBuddyToolBridge(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), FakeBuddy)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.dir = tempfile.TemporaryDirectory()
        FakeBuddy.calls.clear()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def load(self, tools, url=None):
        path = Path(self.dir.name) / 'config.json'
        path.write_text(json.dumps({'buddyUrl': url or f'http://127.0.0.1:{self.server.server_port}', 'tools': tools}))
        spec = importlib.util.spec_from_file_location('cb_bridge_' + uuid.uuid4().hex, ROOT / 'scripts/reachy/tools/code_buddy.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {'CODEBUDDY_REACHY_CONFIG': str(path)}):
            spec.loader.exec_module(module)
        return module

    def test_one_tool_per_allowed_name_with_server_schema_and_no_confirmation(self):
        module = self.load(['view_file'])
        classes = core_tools._tool_classes_from_module(module)
        self.assertEqual([cls.name for cls in classes], ['view_file'])
        tool = classes[0]()
        self.assertEqual(tool.spec()['parameters']['required'], ['path'])
        self.assertEqual(asyncio.run(tool(None, path='note.txt')), {'success': True, 'output': 'ok'})
        self.assertEqual(FakeBuddy.calls, [('/api/tools/view_file/execute', {'parameters': {'path': 'note.txt'}, 'confirmed': False})])

    def test_upstream_tool_names_and_remote_servers_are_refused(self):
        with self.assertRaises(ValueError):
            self.load(['remember'])
        for url in ['http://exemple.test:1', 'http://127.0.0.1@exemple.test:1', 'https://127.0.0.1:1']:
            with self.assertRaises(ValueError):
                self.load(['view_file'], url)
        self.assertEqual(FakeBuddy.calls, [])


if __name__ == '__main__':
    unittest.main()
