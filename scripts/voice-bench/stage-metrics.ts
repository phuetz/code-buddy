/** Nearest-rank p90; missing/failed observations stay explicit. */
export function summarizeDialogueStages(rows: Array<Record<string, unknown>>) {
  const metrics = ['phraseEndToTextMs', 'textToFirstDeltaMs', 'firstDeltaToPcmReadyMs', 'firstDeltaToPlayerCallMs', 'firstDeltaToSoundMs'];
  return {
    attempted: rows.length, successful: rows.filter(row => row.ok === true).length,
    metrics: Object.fromEntries(metrics.map(key => {
      const values = rows.filter(row => row.ok === true).map(row => row[key])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
      const n = values.length;
      return [key, { n, missing: rows.length - n,
        median: n ? (values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2 : null,
        p90: n ? values[Math.ceil(n * .9) - 1] : null }];
    })),
  };
}

/** Parse PCM16 mono RIFF chunks rather than assuming a 44-byte WAV header. */
export function pcm16Signal(wav: Buffer): { durationMs: number; lastSignalMs: number } {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Invalid WAV');
  let rate = 0, data: Buffer | undefined;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4), length = wav.readUInt32LE(offset + 4);
    const begin = offset + 8;
    if (begin + length > wav.length) throw new Error('Truncated WAV');
    if (id === 'fmt ') {
      if (length < 16 || wav.readUInt16LE(begin) !== 1 || wav.readUInt16LE(begin + 2) !== 1
        || wav.readUInt16LE(begin + 14) !== 16) throw new Error('PCM16 mono required');
      rate = wav.readUInt32LE(begin + 4);
    }
    if (id === 'data') data = wav.subarray(begin, begin + length);
    offset = begin + length + length % 2;
  }
  if (!rate || !data || data.length % 2) throw new Error('Missing PCM');
  let last = -1;
  for (let i = 0; i < data.length / 2; i++) if (Math.abs(data.readInt16LE(i * 2)) > 50) last = i;
  if (last < 0) throw new Error('Silent PCM');
  return { durationMs: data.length / 2 / rate * 1000, lastSignalMs: (last + 1) / rate * 1000 };
}
