#!/usr/bin/env python3
"""Score only the artificial corpus. Report lexical WER separately from sensitive words."""
import importlib.util
import json
import math
import re
import sys
import unicodedata
from pathlib import Path


def tokens(text):
    text = ''.join(c for c in unicodedata.normalize('NFD', text.lower()) if not unicodedata.combining(c))
    return re.findall(r'[a-z0-9]+', text)


def distance(left, right):
    row = list(range(len(right) + 1))
    for i, a in enumerate(left, 1):
        next_row = [i]
        for j, b in enumerate(right, 1):
            next_row.append(min(next_row[-1] + 1, row[j] + 1, row[j - 1] + (a != b)))
        row = next_row
    return row[-1]


def quantiles(values):
    values = sorted(values)
    return {name: values[math.ceil(q * len(values)) - 1] if values else None
            for name, q in [('p50_ms', .5), ('p95_ms', .95)]}


def score(measurement, cases):
    errors = words = 0
    critical = []
    for row in measurement['rows']:
        expected = tokens(' '.join(cases[row['id'] - 1][1]))
        actual = tokens(row.get('text', ''))
        errors += distance(expected, actual)
        words += len(expected)
        # Exact lexical omissions: numbers rendered as digits remain visible WER
        # differences, not automatically interpreted as semantic number errors.
        watch = set(expected) & {'lisa', 'exemple', 'ne', 'pas', 'aucun', 'trois', 'deux', 'vingt', 'dix', 'sept', 'douze'}
        missing = sorted(watch - set(actual))
        if missing:
            critical.append({'id': row['id'], 'pass': row['pass'], 'missing_lexemes': missing,
                             'recognized': row.get('text', '')})
    warm = [r['decodeMs'] for r in measurement['rows'] if not r.get('cold')]
    return {'engine': measurement['engine'], 'cases': len(measurement['rows']),
            'nonempty': sum(bool(r.get('text', '').strip()) for r in measurement['rows']),
            'effective_engine_mismatch': sum(r.get('engine') != measurement['engine'] for r in measurement['rows']),
            'lexical_wer': errors / words if words else None,
            'cold_ms': measurement['rows'][0]['decodeMs'], 'warm_file_decode': quantiles(warm),
            'endpoint_420_plus_decode_estimate': quantiles([v + 420 for v in warm]),
            'memory': measurement['memory'], 'critical_lexical_differences': critical,
            'limits': 'file decode; not real VAD. Cold process, OS cache not flushed. WER lexical, digits not normalized.'}


def main():
    spec = importlib.util.spec_from_file_location('corpus', Path(__file__).with_name('generate-corpus.py'))
    corpus = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(corpus)
    print(json.dumps([score(json.loads(Path(p).read_text()), corpus.CASES) for p in sys.argv[1:]], ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
