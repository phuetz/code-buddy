import fs from 'node:fs';
import path from 'node:path';
import { quoteShellArgument } from '../../src/utils/shell-configuration.js';

// A literal Node invocation reaches the sandbox decision in both Bash and PowerShell.
// Keep the destination visible in the command submitted for exact approval.
export function writeFixtureCommand(workspace: string, target: string, content: string): string {
  const script = path.join(workspace, 'write-fixture.cjs');
  fs.writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], process.argv[3], { flag: 'wx' });\n");
  const args = [script, target].map(file => quoteShellArgument(file.split(path.sep).join('/')));
  args.push(quoteShellArgument(content));
  return `node ${args.join(' ')}`;
}
