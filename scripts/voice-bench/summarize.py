#!/usr/bin/env python3
"""Summarize raw-free monotonic traces. Missing observations stay missing."""
import argparse
import json
import math
from collections import defaultdict
from pathlib import Path


def quantiles(values):
    values = sorted(values)
    def rank(fraction):
        return values[math.ceil(fraction * len(values)) - 1] if values else None
    return {'n': len(values), 'p50_ms': rank(.5), 'p90_ms': rank(.9),
            'p95_ms': rank(.95), 'max_ms': values[-1] if values else None}


def observed_metrics(rows, reference, boundary):
    """Only explicit observations attest playback; a player call or return does not."""
    observed = [r for r in rows if r.get('phase') == 'playback_observed'
                and r.get('boundary') == boundary]
    first = lambda content: min((r['atMs'] for r in observed
                                 if r.get('isContent') is content), default=None)
    ack, content = first(False), first(True)
    return {'acknowledgement': None if reference is None or ack is None else ack - reference,
            'content': None if reference is None or content is None else content - reference}


def interruption_metrics(rows, boundary):
    """Count each attempt, even when it cannot be correlated or no stop was seen.

    A stop belongs to the same turn and precedes the next interruption of that turn.
    Missing IDs are never guessed. A stop can only satisfy one attempt.
    """
    starts = sorted((r for r in rows if r.get('phase') == 'human_during_playback'),
                    key=lambda r: r['atMs'])
    stops = sorted((r for r in rows if r.get('phase') == 'playback_stopped_observed'
                    and r.get('boundary') == boundary and r.get('turnId')),
                   key=lambda r: r['atMs'])
    used = set()
    delays = []
    for index, start in enumerate(starts):
        turn = start.get('turnId')
        if not turn:
            continue
        following = next((r['atMs'] for r in starts[index + 1:] if r.get('turnId') == turn), None)
        for stop_index, stop in enumerate(stops):
            if (stop_index not in used and stop['turnId'] == turn and stop['atMs'] >= start['atMs']
                    and (following is None or stop['atMs'] < following)):
                used.add(stop_index)
                delays.append(stop['atMs'] - start['atMs'])
                break
    return delays, len(starts) - len(delays)


def summarize(root):
    config = json.loads((root / 'config.json').read_text())
    results = json.loads((root / 'results.json').read_text())
    keys = [(r['variant'], r['pass'], r['caseId']) for r in results]
    if len(set(keys)) != len(keys):
        raise ValueError('duplicate case results')
    events = defaultdict(list)
    for line in (root / 'events.jsonl').read_text().splitlines():
        row = json.loads(line)
        if 'caseId' in row:
            events[(row['variant'], row['pass'], row['caseId'])].append(row)
    variants = config.get('variants', ['before', 'after'])
    if (not isinstance(variants, list) or not variants or
            any(not isinstance(v, str) or not v for v in variants) or len(set(variants)) != len(variants)):
        raise ValueError('invalid variants')
    expected = config['passes'] * config['cases'] * len(variants)
    first_cases = {r['caseId'] for r in results if r['variant'] == variants[0] and r['pass'] == 1}
    summary = {'schema': 1, 'config': config, 'completed_cases': len(results),
               'expected_cases': expected,
               'complete': (len(results) == expected and
                            len(first_cases) == config['cases'] and
                            all({r['caseId'] for r in results if r['variant'] == variant and r['pass'] == run} == first_cases
                                for variant in variants for run in range(1, config['passes'] + 1))),
               'audible_latency_measured': False, 'groups': {}}
    categories = sorted({'conversation', 'act'} | {r['category'] for r in results})
    for variant in variants:
        for category in categories:
            cohort = [r for r in results if r['variant'] == variant and r['category'] == category]
            measurements = defaultdict(list)
            missing = defaultdict(int)
            excluded_agent_events = 0
            observed = {boundary: defaultdict(list) for boundary in ('software_loopback', 'device')}
            observed_missing = {boundary: defaultdict(int) for boundary in observed}
            for result in cohort:
                rows = events[(variant, result['pass'], result['caseId'])]
                if len({r['pid'] for r in rows}) > 1:
                    raise ValueError('incomparable process clocks')
                phases = defaultdict(list)
                for row in rows:
                    phases[row['phase']].append(row['atMs'])
                reference = max(phases['last_phoneme_reference'], default=None)
                for boundary in observed:
                    for name, value in observed_metrics(rows, reference, boundary).items():
                        if value is None:
                            observed_missing[boundary][name] += 1
                        else:
                            observed[boundary][name].append(value)
                    delays, missing_stops = interruption_metrics(rows, boundary)
                    observed[boundary]['barge_stop'].extend(delays)
                    observed_missing[boundary]['barge_stop'] += missing_stops
                for name, phase in [('release', 'turn_released'), ('stt_final', 'stt_final'),
                                    ('llm_first', 'llm_first_delta'), ('tts_ready', 'tts_segment_ready'),
                                    ('pcm_consumed', 'pcm_consumed'), ('playback_observed', 'playback_observed')]:
                    observations = phases[phase]
                    # Recording 79fd2750 mistakenly labelled the first ACT content event
                    # as a provider delta. That event can be a context warning. Keep the
                    # raw evidence intact, explicitly exclude it from TTFT statistics.
                    if phase == 'llm_first_delta' and category == 'act' and config.get('actMode') == 'agent-plan':
                        excluded_agent_events += len(observations)
                        observations = phases['act_provider_first_delta']
                    if reference is None or not observations:
                        missing[name] += 1
                        continue
                    # An early response remains negative. Never hide it or clamp it to zero.
                    chosen = max(observations) if name == 'stt_final' else min(observations)
                    measurements[name].append(chosen - reference)
            summary['groups'][f'{variant}/{category}'] = {
                'excluded_non_provider_act_events': excluded_agent_events,
                'n': len(cohort), 'retained': sum(r['retained'] for r in cohort),
                'early': sum(r['early'] > 0 for r in cohort),
                'split': sum(r['accepted'] > 1 for r in cohort),
                'no_response': sum(r['accepted'] == 0 for r in cohort),
                'pipeline_errors': sum(r['errors'] for r in cohort),
                'output_missing': sum(r.get('outputCount', 0) == 0 for r in cohort),
                'observed_by_boundary': {boundary: {
                    name: {**quantiles(observed[boundary][name]), 'missing': observed_missing[boundary][name],
                           **({'attempts': len(observed[boundary][name]) + observed_missing[boundary][name]}
                              if name == 'barge_stop' else {})}
                    for name in ('acknowledgement', 'content', 'barge_stop')}
                    for boundary in observed},
                'from_last_reference': {name: {**quantiles(measurements[name]), 'missing': missing[name]}
                    for name in ['release', 'stt_final', 'llm_first', 'tts_ready', 'pcm_consumed', 'playback_observed']},
            }
            device = summary['groups'][f'{variant}/{category}']['observed_by_boundary']['device']
            summary['audible_latency_measured'] |= any(device[name]['n'] > 0 for name in ('acknowledgement', 'content'))
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    args = parser.parse_args()
    result = summarize(args.run)
    target = args.run / 'summary.json'
    with target.open('x') as out:
        json.dump(result, out, indent=2)
        out.write('\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
