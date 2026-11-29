// Deterministic adapter regression, separate from the autonomous model trials.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';
import type { ToolResult } from '../../src/types/index.js';

const tool = new ComputerControlTool();
const evidence: Array<{ step: string; result: ToolResult }> = [];
let result = await tool.execute({ action: 'observe' });
evidence.push({ step: 'initial', result });
for (const value of [1, 2]) {
  if (!result.success) break;
  const observationId = (result.data as { observationId: string }).observationId;
  result = await tool.execute({
    action: 'act', operation: 'click', observationId, role: 'button', name: 'Valider',
    expect: { kind: 'visual', description: `The counter reads ${value}.` },
  });
  evidence.push({ step: `counter-${value}`, result });
}
// Screenshots are separately preserved by the harness. Avoid duplicating them
// in the transcript, whose objective remains unknown until visual review.
writeFileSync(join(process.cwd(), 'avalonia-observed-probe.json'), JSON.stringify(evidence, (key, value) => key === 'screenshot' ? undefined : value, 2));
process.stdout.write(JSON.stringify(evidence, (key, value) => key === 'screenshot' ? undefined : value, 2));
if (evidence.length !== 3 || evidence.some(step => !step.result.success)) process.exitCode = 1;
