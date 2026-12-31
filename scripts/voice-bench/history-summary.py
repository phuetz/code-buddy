#!/usr/bin/env python3
"""Read host logs without exporting their text. No audio/credentials are opened."""
import argparse
import collections
import hashlib
import json
import math
from pathlib import Path


def stats(values):
    values = sorted(values)
    n = len(values)
    return dict(n=n, median=(values[(n - 1) // 2] + values[n // 2]) / 2 if n else None,
                p90=values[math.ceil(n * .9) - 1] if n else None)


def summarize(logs, turns):
    import re
    metrics, dates = collections.defaultdict(list), collections.defaultdict(list)
    engines, models, counts = collections.Counter(), collections.Counter(), collections.Counter()
    seen, sources = set(), []
    for file in sorted(logs.glob('codebuddy*.log')):
        raw = file.read_bytes()
        sources.append(dict(name=file.name, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest()))
        for line in raw.splitlines():
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            message, at = row.get('message', ''), row.get('timestamp', '')
            if not isinstance(message, str) or not isinstance(at, str):
                continue
            identity = hashlib.sha256((at + message).encode()).digest()
            if identity in seen:
                continue
            seen.add(identity)
            values = {k: int(v) for k, v in re.findall(r'(\w+)=(-?\d+)ms', message)}
            group = None
            if '[speech] loop timings:' in message:
                group = 'response' if 'perceived' in values else 'without_playback_metric'
            elif '[voice] phase latency:' in message:
                group = 'voice_phase'
                if 'providerDelta' in values and values['providerDelta'] >= 0 and values.get('contentAudio', -1) >= 0:
                    values['deltaToContentRequest'] = values['contentAudio'] - values['providerDelta']
            if group:
                counts[group] += 1
                for key, value in values.items():
                    if value < 0 and key != 'deltaToContentRequest':
                        continue  # legacy -1 means absent, never zero
                    name = f'{group}_{key}'
                    metrics[name].append(value)
                    dates[name].append(at)
            if '[speech] heard (' in message:
                match = re.search(r'engine=([a-z0-9-]+)', message)
                if match:
                    engines[match[1]] += 1
            if '[voice] stream reply model:' in message:
                match = re.search(r'model: ([a-zA-Z0-9:._/-]{1,100})', message)
                if match:
                    models[match[1]] += 1
    journal_dates = []
    for file in sorted(turns.parent.glob(turns.name + '*')):
        if not file.is_file():
            continue
        for line in file.read_bytes().splitlines():
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(row.get('ts'), str):
                journal_dates.append(row['ts'])
    return dict(method='retained host JSON logs; duplicate timestamp/message removed; no acoustic ground truth',
                sources=sources, cohorts=counts, heardEngines=engines, streamModels=models,
                completedJournal=dict(n=len(journal_dates), dates=[min(journal_dates), max(journal_dates)] if journal_dates else []),
                metrics={key: dict(**stats(values), dates=[min(dates[key]), max(dates[key])]) for key, values in metrics.items()})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--logs', type=Path, required=True)
    parser.add_argument('--turns', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = summarize(args.logs, args.turns)
    with args.output.open('x') as file:
        json.dump(result, file, indent=2)
        file.write('\n')
    print(json.dumps(dict(cohorts=result['cohorts'], metrics=len(result['metrics']))))
