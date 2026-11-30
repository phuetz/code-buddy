// Deterministic oracle qualification, outside the autonomous A/B denominator.
// Run with cowork-computer-use.mjs --probe-script and an empty --cases array.
import { writeFileSync } from 'node:fs';
import { ComputerControlTool, type ComputerControlInput } from '../../src/tools/computer-control-tool.js';

const tool = new ComputerControlTool();
const records: unknown[] = [];
let result = await tool.execute({ action: 'observe' });
records.push(result);
const field = 'e.g. fix the login bug, or create a dashboard…';
const actions: ComputerControlInput[] = [
  { action: 'act', operation: 'fill_text_field', role: 'text-field', name: field, text: 'bonjour',
    expect: { kind: 'value', role: 'text-field', name: field, value: 'bonjour' } },
  { action: 'act', operation: 'click', role: 'button', name: 'Send',
    expect: { kind: 'visual', description: 'Message envoyé et réponse assistant visible' } },
];
try {
  for (const action of actions) {
    if (!result.success) throw new Error(result.error ?? 'Observation failed');
    result = await tool.execute({ ...action, observationId: (result.data as { observationId: string }).observationId });
    records.push(result);
  }
  if (!result.success) throw new Error(result.error ?? 'Input failed');
} finally {
  writeFileSync('reply-probe.json', JSON.stringify(records, (key, value) => key === 'screenshot' ? undefined : value, 2));
}
