"""Régressions du dénominateur et des latences négatives/absentes."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('bench_summary', Path(__file__).resolve().parents[2] / 'scripts/voice-bench/summarize.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class Statistiques(unittest.TestCase):
    def test_quantiles_vides_et_rang_superieur(self):
        self.assertEqual(module.quantiles([]), {'n': 0, 'p50_ms': None, 'p90_ms': None, 'p95_ms': None, 'max_ms': None})
        self.assertEqual(module.quantiles(list(range(1, 46))), {'n': 45, 'p50_ms': 23, 'p90_ms': 41, 'p95_ms': 43, 'max_ms': 45})

    def test_observations_separent_frontieres_et_types_sans_inventer_arret(self):
        rows = [
            dict(phase='playback_requested', atMs=1010, isContent=False, boundary='software_loopback'),
            dict(phase='playback_observed', atMs=1020, isContent=False, boundary='software_loopback'),
            dict(phase='playback_observed', atMs=1050, isContent=True, boundary='device'),
            dict(phase='playback_observed', atMs=1060, isContent=True, boundary='software_loopback'),
            dict(phase='human_during_playback', atMs=1100),
            dict(phase='playback_end', atMs=1110, boundary='software_loopback'),
            dict(phase='playback_stopped_observed', atMs=1090, boundary='software_loopback'),
            dict(phase='playback_stopped_observed', atMs=1130, boundary='device'),
        ]
        self.assertEqual(module.observed_metrics(rows, 1000, 'software_loopback'),
                         {'acknowledgement': 20, 'content': 60})
        self.assertEqual(module.observed_metrics(rows, 1000, 'device'),
                         {'acknowledgement': None, 'content': 50})
        self.assertEqual(module.interruption_metrics(rows, 'device'), ([], 1))  # no turn ID

    def test_interruptions_ne_melangent_pas_les_tours_ni_les_tentatives(self):
        rows = [
            dict(phase='human_during_playback', atMs=3100, turnId='t1'),
            dict(phase='human_during_playback', atMs=3600, turnId='t2'),
            dict(phase='playback_stopped_observed', atMs=3620, turnId='t2', boundary='software_loopback'),
            dict(phase='human_during_playback', atMs=4000, turnId='t2'),
            dict(phase='human_during_playback', atMs=4100, turnId='t2'),
            dict(phase='playback_stopped_observed', atMs=4120, turnId='t2', boundary='software_loopback'),
            dict(phase='human_during_playback', atMs=4200),
            dict(phase='playback_stopped_observed', atMs=4210, boundary='software_loopback'),
        ]
        self.assertEqual(module.interruption_metrics(rows, 'software_loopback'), ([20, 20], 3))
        self.assertEqual(module.interruption_metrics(rows, 'device'), ([], 5))
        self.assertEqual(module.interruption_metrics([], 'device'), ([], 0))
        rows = [dict(phase='human_during_playback', atMs=100, turnId='t1'),
                dict(phase='playback_stopped_observed', atMs=110, turnId='t1', boundary='device'),
                dict(phase='human_during_playback', atMs=200, turnId='t2')]
        self.assertEqual(module.interruption_metrics(rows, 'device'), ([10], 1))

    def test_un_echec_reste_dans_le_denominateur(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'config.json').write_text(json.dumps({'passes': 1, 'cases': 1}))
            row = dict(variant='before', category='conversation', caseId='tour-1', **{'pass': 1})
            (root / 'results.json').write_text(json.dumps([{**row, 'retained': False, 'early': 1, 'accepted': 2, 'errors': 0}]))
            events = [{**row, 'pid': 10, 'phase': phase, 'atMs': at}
                      for phase, at in [('last_phoneme_reference', 1000), ('turn_released', 900)]]
            (root / 'events.jsonl').write_text('\n'.join(map(json.dumps, events)))
            result = module.summarize(root)
            group = result['groups']['before/conversation']
            self.assertFalse(result['complete'])
            self.assertFalse(result['audible_latency_measured'])
            self.assertEqual(group['n'], 1)
            self.assertEqual(group['retained'], 0)
            self.assertEqual(group['from_last_reference']['release']['p50_ms'], -100)
            self.assertEqual(group['from_last_reference']['playback_observed']['missing'], 1)
            self.assertIsNone(group['from_last_reference']['playback_observed']['p50_ms'])
            for boundary in ('software_loopback', 'device'):
                for metric in ('acknowledgement', 'content'):
                    self.assertEqual(group['observed_by_boundary'][boundary][metric]['missing'], 1)
                    self.assertEqual(group['observed_by_boundary'][boundary][metric]['n'], 0)
                self.assertEqual(group['observed_by_boundary'][boundary]['barge_stop']['attempts'], 0)
                self.assertEqual(group['observed_by_boundary'][boundary]['barge_stop']['missing'], 0)

    def test_observations_sont_agregees_sans_exclure_un_echec(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'config.json').write_text(json.dumps({'passes': 1, 'cases': 2}))
            base = dict(variant='before', category='conversation', **{'pass': 1})
            results = [{**base, 'caseId': name, 'retained': retained, 'early': 0,
                        'accepted': 1, 'errors': 0} for name, retained in [('a', True), ('b', False)]]
            (root / 'results.json').write_text(json.dumps(results))
            events = [{**base, 'caseId': 'a', 'pid': 1, **event} for event in [
                dict(phase='last_phoneme_reference', atMs=100),
                dict(phase='playback_observed', atMs=120, boundary='software_loopback', isContent=False),
                dict(phase='playback_observed', atMs=150, boundary='software_loopback', isContent=True),
                dict(phase='human_during_playback', atMs=200, turnId='t1'),
                dict(phase='playback_stopped_observed', atMs=225, boundary='software_loopback', turnId='t1'),
            ]]
            (root / 'events.jsonl').write_text('\n'.join(map(json.dumps, events)))
            group = module.summarize(root)['groups']['before/conversation']
            self.assertEqual(group['n'], 2)
            for name, delay in [('acknowledgement', 20), ('content', 50)]:
                metric = group['observed_by_boundary']['software_loopback'][name]
                self.assertEqual((metric['n'], metric['missing'], metric['p90_ms']), (1, 1, delay))
            metric = group['observed_by_boundary']['software_loopback']['barge_stop']
            self.assertEqual((metric['n'], metric['missing'], metric['attempts'], metric['p90_ms']), (1, 0, 1, 25))

    def test_variantes_configurees_control_et_device(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'config.json').write_text(json.dumps({'passes': 1, 'cases': 1, 'variants': ['lisa', 'realtime']}))
            row = dict(variant='lisa', category='control', caseId='a', **{'pass': 1})
            (root / 'results.json').write_text(json.dumps([{**row, 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0}]))
            events = [{**row, 'pid': 1, **event} for event in [
                dict(phase='last_phoneme_reference', atMs=100),
                dict(phase='playback_observed', atMs=150, boundary='device', isContent=True),
            ]]
            (root / 'events.jsonl').write_text('\n'.join(map(json.dumps, events)))
            result = module.summarize(root)
            self.assertEqual(result['expected_cases'], 2)
            self.assertFalse(result['complete'])
            self.assertTrue(result['audible_latency_measured'])
            self.assertEqual(result['groups']['lisa/control']['observed_by_boundary']['device']['content']['p50_ms'], 50)
            (root / 'results.json').write_text(json.dumps([
                {**row, 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0},
                {**row, 'caseId': 'unexpected', 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0},
            ]))
            self.assertFalse(module.summarize(root)['complete'])  # the realtime variant did not run
            (root / 'results.json').write_text(json.dumps([
                {**row, 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0},
                {**row, 'variant': 'realtime', 'caseId': 'different', 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0},
            ]))
            self.assertFalse(module.summarize(root)['complete'])  # different corpora cannot be compared

    def test_avis_act_exclu_du_ttft(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'config.json').write_text(json.dumps({'passes': 1, 'cases': 1, 'actMode': 'agent-plan'}))
            row = dict(variant='before', category='act', caseId='tour-16', **{'pass': 1})
            (root / 'results.json').write_text(json.dumps([{**row, 'retained': True, 'early': 0, 'accepted': 1, 'errors': 0}]))
            events = [{**row, 'pid': 1, 'phase': phase, 'atMs': at}
                      for phase, at in [('last_phoneme_reference', 1000), ('llm_first_delta', 1100)]]
            (root / 'events.jsonl').write_text('\n'.join(map(json.dumps, events)))
            group = module.summarize(root)['groups']['before/act']
            self.assertEqual(group['excluded_non_provider_act_events'], 1)
            self.assertIsNone(group['from_last_reference']['llm_first']['p50_ms'])
            self.assertEqual(group['from_last_reference']['llm_first']['missing'], 1)


if __name__ == '__main__':
    unittest.main()
