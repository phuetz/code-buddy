import importlib.util
import contextlib
import io
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('bench', Path(__file__).parents[2] / 'scripts/voice-bench/banc-hote-pipewire.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class HostBench(unittest.TestCase):
    def test_human_reference_is_selected_and_paths_cannot_escape(self):
        self.assertEqual(m.input_file(Path('/corpus'), {'file': 'mix.wav', 'human_reference_file': 'human.wav'}), Path('/corpus/human.wav'))
        with self.assertRaises(ValueError):
            m.input_file(Path('/corpus'), {'file': 'mix.wav', 'human_reference_file': '../private.wav'})

    def test_background_noise_does_not_move_reference_end(self):
        # Input monitor continues detecting noise until 6.5 s, speech ends at 5 s.
        inp = {'firstObservedNs': 1_000_000_000, 'lastObservedNs': 7_500_000_000}
        self.assertEqual(m.reference_end_ns(inp, {'last_phoneme_ms': 5000}, 0), 6_000_000_000)
        self.assertEqual(m.reference_end_ns(inp, {'last_phoneme_ms': 5000}, 16000), 5_000_000_000)

    def test_first_completed_segment_does_not_complete_two_segment_case(self):
        self.assertFalse(m.case_complete({'active': 0, 'accepted': 1, 'completed': 1, 'starts': 2, 'finals': 1}, 2))
        self.assertTrue(m.case_complete({'active': 0, 'accepted': 2, 'completed': 2, 'starts': 2, 'finals': 2}, 2))
        self.assertFalse(m.case_complete({'active': 1, 'accepted': 2, 'completed': 1, 'starts': 2, 'finals': 2}, 2))

    def test_empty_capture_is_bounded_without_claiming_completion(self):
        clock = [0.0]
        child = SimpleNamespace(poll=lambda: 0)
        state = {'active': 0, 'accepted': 0, 'completed': 0, 'starts': 1, 'finals': 0}
        with patch.object(m, 'request', return_value=state), patch.object(m.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(m.time, 'sleep', side_effect=lambda delta: clock.__setitem__(0, clock[0] + delta)):
            result, status = m.wait_case(5701, child, 1)
        self.assertEqual(status, 'incomplete_capture')
        self.assertLess(clock[0], 10)
        self.assertEqual(result['finals'], 0)

    def test_waits_for_injection_and_both_finals(self):
        clock = [0.0]
        def state(*_):
            n = 2 if clock[0] >= 3 else 1
            return {'active': 0, 'accepted': n, 'completed': n, 'starts': 2, 'finals': n}
        child = SimpleNamespace(poll=lambda: 0 if clock[0] >= 4 else None)
        with patch.object(m, 'request', side_effect=state), patch.object(m.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(m.time, 'sleep', side_effect=lambda delta: clock.__setitem__(0, clock[0] + delta)):
            result, status = m.wait_case(5701, child, 2)
        self.assertEqual(status, 'complete')
        self.assertGreaterEqual(clock[0], 6)
        self.assertEqual(result['completed'], 2)

    def test_case_failure_closes_its_instance_capture_and_monitor_threads(self):
        args = SimpleNamespace(sortie=Path('/data/_qa/run'), corpus=Path('/corpus'),
            sense_bin=Path('/bin/sense'), model_dir=Path('/models'), sense_lib_dir=Path('/libs'),
            ollama='http://localhost:11434', model='test')
        resources = SimpleNamespace(files=[], start=Mock(return_value=SimpleNamespace(poll=lambda: 0)), close=Mock())
        monitor = SimpleNamespace(reset=Mock(), snapshot=lambda: {'capturedFrames': 160},
                                  thread=SimpleNamespace(join=Mock(), is_alive=lambda: False))
        with patch.object(m, 'Resources', return_value=resources), patch.object(m, 'Monitor', return_value=monitor), \
             patch.object(m, 'free_ports', return_value=[5701, 5702]), patch.object(m, 'request', return_value={}), \
             patch.object(m, 'capture_ready', return_value=True), patch.object(m, 'first_signal_sample', return_value=0), \
             patch.object(m, 'wait_case', side_effect=RuntimeError('failure')), patch.object(m.time, 'sleep'), \
             patch.object(Path, 'mkdir'), patch.object(Path, 'write_text'), patch.object(Path, 'open', side_effect=lambda *_: io.BytesIO()):
            with self.assertRaisesRegex(RuntimeError, 'failure'):
                m.run_case(args, Path('/repo'), 'cb-voice-bench-abcd', 'after', 1,
                           {'id': 1, 'file': 'one.wav', 'category': 'conversation'})
        resources.close.assert_called_once()
        self.assertEqual(monitor.thread.join.call_count, 2)
        # Empty-final forwarding belongs to the isolated capture child only.
        calls = resources.start.call_args_list
        self.assertNotIn('CODEBUDDY_SENSORY_REPAIR', calls[0].kwargs['env'])
        self.assertEqual(calls[1].kwargs['env']['CODEBUDDY_SENSORY_REPAIR'], 'true')

    def test_case_id_cannot_write_outside_its_directory(self):
        with patch.object(Path, 'mkdir') as mkdir:
            with self.assertRaises(ValueError):
                m.run_case(SimpleNamespace(), Path('/repo'), 'cb-voice-bench-abcd', 'after', 1,
                           {'id': '../../outside'})
        mkdir.assert_not_called()

    def test_readiness_requires_exact_fake_microphone_and_connected_bridge(self):
        with patch.object(Path, 'read_text', side_effect=[
                '[buddy-sense] live-audio: listening (pulse:real-mic, aec:fallback)',
                '[sensory] daemon connected']):
            self.assertFalse(m.capture_ready(Path('/data/_qa/run'), 'cb-voice-bench-abcd'))
        with patch.object(Path, 'read_text', side_effect=[
                '[buddy-sense] live-audio: listening (pulse:cb-voice-bench-abcd-mic, aec:fallback)',
                '[sensory] daemon connected']):
            self.assertTrue(m.capture_ready(Path('/data/_qa/run'), 'cb-voice-bench-abcd'))

    def test_only_temporary_virtual_nodes_and_no_defaults(self):
        commands = m.node_commands('cb-voice-bench-abcdef123456')
        text = repr(commands)
        self.assertEqual(len(commands), 2)
        self.assertNotIn('set-default', text)
        self.assertNotIn('echo-cancel', text)
        self.assertNotIn('BRIO', text)
        self.assertTrue(all(c[0] == 'pw-loopback' for c in commands))
        self.assertTrue(all('node.autoconnect=false' in ' '.join(c) for c in commands))
        with self.assertRaises(ValueError):
            m.node_commands('Code Buddy AEC playback')

    def test_native_record_and_play_cannot_fall_back_to_defaults(self):
        capture = m.capture_command('cb-voice-bench-abcd-out.monitor')
        self.assertEqual(capture[0], 'pw-record')
        self.assertIn('cb-voice-bench-abcd-out.monitor', capture)
        self.assertIn('node.dont-fallback=true', ' '.join(capture))
        self.assertEqual(capture[-1], '-')
        play = m.play_command('cb-voice-bench-abcd-in', Path('/corpus/a.wav'))
        self.assertEqual(play[0], 'pw-play')
        self.assertIn('cb-voice-bench-abcd-in', play)
        for source in ('default', 'Code Buddy AEC playback', 'BRIO'):
            with self.assertRaises(ValueError):
                m.capture_command(source)
            with self.assertRaises(ValueError):
                m.play_command(source, Path('/corpus/a.wav'))

    def test_setup_failure_stops_only_started_native_nodes(self):
        first = SimpleNamespace(pid=76543, wait=lambda timeout: 0)
        spawn = Mock(side_effect=[first, OSError('setup')])
        resources = m.Resources(popen=spawn)
        with patch.object(m.os, 'killpg') as kill:
            try:
                with self.assertRaises(OSError):
                    for command in m.node_commands('cb-voice-bench-abcd'):
                        resources.start(command)
            finally:
                resources.close()
            kill.assert_called_once_with(76543, m.signal.SIGTERM)
        resources.close()

    @unittest.skipUnless(hasattr(m.os, 'killpg'), 'Nettoyage des groupes POSIX réservé au banc Linux')
    def test_only_owned_process_groups_are_stopped(self):
        resources = m.Resources()
        child = SimpleNamespace(pid=76543, wait=lambda timeout: 0)
        resources.processes.append(child)
        with patch.object(m.os, 'killpg') as kill:
            resources.close()
        kill.assert_called_once_with(76543, m.signal.SIGTERM)

    def test_environment_excludes_tokens_and_disables_AEC_autoselection(self):
        args = SimpleNamespace(sense_bin=Path('/bin/sense'), model_dir=Path('/models'), sense_lib_dir=Path('/libs'), ollama='http://localhost:11434', model='test')
        with patch.dict(m.os.environ, {'OPENAI_API_KEY': 'NEVER_COPY', 'BUDDY_SENSE_AEC_SOURCE': 'protected-source'}):
            env = m.instance_env(args, 'cb-voice-bench-abcd', 'after', 5701, 5702, Path('/data/_qa/run'))
        self.assertNotIn('OPENAI_API_KEY', env)
        self.assertNotIn('BUDDY_SENSE_AEC_SOURCE', env)
        self.assertEqual(env['BUDDY_SENSE_AEC'], 'off')
        self.assertEqual(env['PULSE_SOURCE'], 'cb-voice-bench-abcd-mic')
        self.assertEqual(env['PULSE_SINK'], 'cb-voice-bench-abcd-out')
        self.assertEqual(env['PULSE_PROP'], 'node.dont-fallback=true node.dont-reconnect=true node.dont-move=true')
        self.assertTrue(all(env[flag] == 'true' for flag in m.FLAGS))

    def test_dry_run_opens_no_socket_process_or_file(self):
        argv = ['bench', '--a-blanc', '--corpus', '/missing', '--sortie', '/data/_qa/missing',
                '--sense-bin', '/missing/bin', '--sense-lib-dir', '/missing/lib', '--model-dir', '/missing/model', '--ollama', 'http://localhost:11434']
        output = io.StringIO()
        with patch('sys.argv', argv), patch.object(m.subprocess, 'run', side_effect=AssertionError('process')), \
             patch.object(m.socket, 'socket', side_effect=AssertionError('socket')), \
             patch.object(Path, 'mkdir', side_effect=AssertionError('write')), contextlib.redirect_stdout(output):
            m.main()
        self.assertIn('pw-loopback', output.getvalue())
        self.assertNotIn('pactl', output.getvalue())
        self.assertIn('127.0.0.1:5702', output.getvalue())


if __name__ == '__main__':
    unittest.main()
