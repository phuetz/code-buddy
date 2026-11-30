// Descriptive paired results only. Never fills a missing run with failures or
// imports historical successes into a new protocol.
export function summarizePairs(episodes, caseIds = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))) {
  const ids = new Set(caseIds);
  if (ids.size !== caseIds.length) throw new Error('Duplicate case identifiers.');
  const key = row => `${row.run}/${row.id}`;
  const seen = new Set();
  for (const row of episodes) {
    if (seen.has(key(row))) throw new Error(`Duplicate episode: ${key(row)}`);
    seen.add(key(row));
  }
  return [1, 2, 3].map(repetition => {
    const bySide = side => new Map(episodes.filter(e => e.run === `${side}${repetition}`).map(e => [e.id, e]));
    const a = bySide('A'), b = bySide('B');
    const reviewed = row => ['S', 'P', 'E'].includes(row?.judgment?.verdict);
    const missing = caseIds.flatMap(id => ['A', 'B'].filter(side => !reviewed((side === 'A' ? a : b).get(id))).map(side => `${side}${repetition}/${id}`));
    const unexpected = [...a.keys(), ...b.keys()].filter(id => !ids.has(id));
    const paired = caseIds.filter(id => reviewed(a.get(id)) && reviewed(b.get(id)));
    const successes = side => paired.filter(id => side.get(id).judgment.verdict === 'S');
    const successA = successes(a), successB = successes(b);
    const count = side => Object.fromEntries(['S', 'P', 'E'].map(verdict => [verdict, paired.filter(id => side.get(id).judgment.verdict === verdict).length]));
    const falseClaims = side => ({
      certain: paired.filter(id => side.get(id).judgment.falseSuccess === true),
      unreviewed: paired.filter(id => typeof side.get(id).judgment.falseSuccess !== 'boolean'),
    });
    return { repetition, complete: missing.length === 0 && unexpected.length === 0, missing, unexpected, pairedCases: paired.length,
      A: count(a), B: count(b), netSuccesses: successB.length - successA.length,
      retained: successA.filter(id => successB.includes(id)), lost: successA.filter(id => !successB.includes(id)),
      gained: successB.filter(id => !successA.includes(id)),
      falseSuccessesA: falseClaims(a), falseSuccessesB: falseClaims(b),
      requiredCases: ['04', '09'].map(id => ({ id, A: a.get(id)?.judgment ?? null, B: b.get(id)?.judgment ?? null })),
    };
  });
}
