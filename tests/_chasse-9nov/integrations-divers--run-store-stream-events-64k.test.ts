/**
 * Chasse aux bogues 2026-11-09 — RunStore.streamEvents() sur un run terminé.
 *
 * streamEvents() lit au plus 64 Kio par tour et sort après la première lecture
 * quand le run n'est plus actif ; la ligne à cheval sur la limite de bloc est
 * coupée en deux moitiés invalides, avalées par le catch. `buddy run tail <id>`
 * (run-viewer.ts tailRun) affiche alors un journal tronqué suivi de
 * « [Stream ended] ».
 *
 * Ce test affirme le comportement CORRECT : tout le journal est produit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunStore, type RunEvent } from '../../src/observability/run-store.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const DECISIONS = 400;

async function collect(stream: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('RunStore.streamEvents — run terminé de plus de 64 Kio', () => {
  let dir: string;
  const previousAuditDir = process.env.CODEBUDDY_AUDIT_DIR;

  beforeEach(() => {
    dir = makeTmpDir('run-store-stream-64k-', os.tmpdir());
    process.env.CODEBUDDY_AUDIT_DIR = path.join(dir, 'audit');
  });

  afterEach(() => {
    if (previousAuditDir === undefined) delete process.env.CODEBUDDY_AUDIT_DIR;
    else process.env.CODEBUDDY_AUDIT_DIR = previousAuditDir;
    removeTestDir(dir);
  });

  async function writeLongRun(): Promise<{ runsDir: string; runId: string; store: RunStore }> {
    const runsDir = path.join(dir, 'runs');
    const store = new RunStore(runsDir);
    const runId = store.startRun('o');
    for (let i = 0; i < DECISIONS; i++) {
      store.emit(runId, { type: 'decision', data: { i, pad: 'x'.repeat(300) } });
    }
    store.endRun(runId, 'completed');
    await store.whenStreamsClosed();
    return { runsDir, runId, store };
  }

  it('produit les 402 événements du journal, dans le même processus', async () => {
    const { runsDir, runId, store } = await writeLongRun();
    const journal = path.join(runsDir, runId, 'events.jsonl');
    const lines = fs.readFileSync(journal, 'utf-8').split('\n').filter((l) => l.trim());
    // Précondition : le journal est complet et dépasse 64 Kio.
    expect(fs.statSync(journal).size).toBeGreaterThan(2 * 64 * 1024);
    expect(lines.length).toBe(DECISIONS + 2);

    const streamed = await collect(store.streamEvents(runId, 30_000));
    store.dispose();

    const decisionIndexes = streamed
      .filter((e) => e.type === 'decision')
      .map((e) => (e.data as { i: number }).i);
    expect(streamed.length).toBe(DECISIONS + 2);
    expect(decisionIndexes).toEqual(Array.from({ length: DECISIONS }, (_, i) => i));
    expect(streamed.at(-1)?.type).toBe('run_end');
  });

  it('produit les 402 événements depuis un autre RunStore (cas de `buddy run tail`)', async () => {
    const { runsDir, runId, store } = await writeLongRun();
    store.dispose();

    const reader = new RunStore(runsDir);
    const streamed = await collect(reader.streamEvents(runId, 30_000));
    const full = reader.getEvents(runId);
    reader.dispose();

    expect(full.length).toBe(DECISIONS + 2);
    expect(streamed.length).toBe(full.length);
    expect(streamed.map((e) => e.ts)).toEqual(full.map((e) => e.ts));
  });

  it("ne perd pas l'événement à cheval sur la limite de 64 Kio pendant un run actif", async () => {
    // Entre 64 et 128 Kio : deux lectures suffisent, seule la coupure de ligne peut perdre un événement.
    const count = 200;
    const runsDir = path.join(dir, 'runs');
    const store = new RunStore(runsDir);
    const runId = store.startRun('o');
    for (let i = 0; i < count; i++) {
      store.emit(runId, { type: 'decision', data: { i, pad: 'x'.repeat(300) } });
    }
    await store.flushRun(runId);
    const size = fs.statSync(path.join(runsDir, runId, 'events.jsonl')).size;
    expect(size).toBeGreaterThan(64 * 1024);
    expect(size).toBeLessThan(2 * 64 * 1024);

    const iterator = store.streamEvents(runId, 30_000)[Symbol.asyncIterator]();
    const streamed: RunEvent[] = [];
    const first = await iterator.next(); // run actif : première lecture de 64 Kio
    if (!first.done) streamed.push(first.value);
    store.endRun(runId, 'completed');
    await store.whenStreamsClosed();
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      streamed.push(next.value);
    }
    store.dispose();

    const decisionIndexes = streamed
      .filter((e) => e.type === 'decision')
      .map((e) => (e.data as { i: number }).i);
    expect(decisionIndexes).toEqual(Array.from({ length: count }, (_, i) => i));
  });
});
