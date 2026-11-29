// Deterministic regression only: not a model episode and not an oracle action
// during A/B. All changes go through the production computer_control tool.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ComputerControlTool, type ComputerControlInput } from '../../src/tools/computer-control-tool.js';

const tool = new ComputerControlTool();
const records: unknown[] = [];
let result = await tool.execute({ action: 'observe' });
records.push(result);
const transition = async (input: ComputerControlInput) => {
  if (!result.success) throw new Error(result.error ?? 'Previous observation failed.');
  result = await tool.execute({ ...input, observationId: (result.data as { observationId: string }).observationId });
  records.push(result);
  if (!result.success) throw new Error(result.error ?? 'Transition failed.');
};
try {
  for (const text of ['Crème brûlée ✅', '']) {
    await transition({ action: 'act', operation: 'fill_text_field', role: 'text-field', name: 'e.g. fix the login bug, or create a dashboard…', text,
      expect: { kind: 'value', role: 'text-field', name: 'e.g. fix the login bug, or create a dashboard…', value: text } });
  }
  await transition({ action: 'act', operation: 'click', role: 'button', name: '⚙️ Advanced',
    expect: { kind: 'visible', role: 'text', name: 'Fonctionnalités avancées' } });
  // The visible card title is inert. It must be refused, even though its text
  // resembles the requested control. This was one of the historical failures.
  const refused = await tool.execute({ action: 'act', operation: 'click', observationId: (result.data as { observationId: string }).observationId,
    role: 'text', name: 'Réglages', expect: { kind: 'visual', description: 'Settings controls opened.' } });
  records.push(refused);
  if (refused.success) throw new Error('Inert settings label was accepted.');
} finally {
  const text = JSON.stringify(records, (key, value) => key === 'screenshot' ? undefined : value, 2);
  writeFileSync(join(process.cwd(), 'cowork-observed-probe.json'), text);
  process.stdout.write(text);
}
