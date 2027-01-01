import fs from 'node:fs';
import path from 'node:path';
import { quoteShellArgument } from '../../src/utils/shell-configuration.js';

/**
 * macOS resolves `/var/…` to `/private/var/…`. In a command, the word `private`
 * asks for the "names a secret" approval, which comes before the sandbox
 * decision these fixtures exercise. Write the same folder by its short name,
 * only when both names really lead to it.
 */
export function shortMacSpelling(file: string): string {
  const short = file.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');
  if (short === file) return file;
  try {
    return fs.realpathSync(path.dirname(short)) === fs.realpathSync(path.dirname(file)) ? short : file;
  } catch {
    return file;
  }
}

// A literal Node invocation reaches the sandbox decision in both Bash and PowerShell.
// Keep the destination visible in the command submitted for exact approval.
export function writeFixtureCommand(workspace: string, target: string, content: string): string {
  const script = path.join(workspace, 'write-fixture.cjs');
  fs.writeFileSync(script, "require('node:fs').writeFileSync(process.argv[2], process.argv[3], { flag: 'wx' });\n");
  const args = [script, target].map(file => quoteShellArgument(shortMacSpelling(file).split(path.sep).join('/')));
  args.push(quoteShellArgument(content));
  return `node ${args.join(' ')}`;
}
