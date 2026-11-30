import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { SearchTool } from '../../src/tools/search.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { approveSandboxUnavailableEscalations, clearSandboxEscalationBridge } from '../helpers/sandbox-escalation-bridge.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';

describe('recoverable shell output and zero-match searches', () => {
  let dir: string;
  let bash: BashTool;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-output-recovery-'));
    initializeGitFixture(dir);
    bash = new BashTool();
    bash.setSelfHealing(false);
    approveSandboxUnavailableEscalations(ConfirmationService.getInstance());
  });
  afterEach(() => { bash.dispose(); clearSandboxEscalationBridge(ConfirmationService.getInstance()); rmSync(dir, { recursive: true, force: true }); });

  it.each(['buffered', 'streaming'])('%s shell retains the complete middle and gives the model a readable archive', async mode => {
    const full = 'HEAD\n' + 'line\n'.repeat(60000) + 'MIDDLE_ONLY\n' + 'tail\n'.repeat(60000) + 'END\n';
    writeFileSync(join(dir, 'spam.cjs'), `process.stdout.write(${JSON.stringify(full)});`);
    let result;
    if (mode === 'buffered') result = await bash.execute('node spam.cjs', 30000, dir);
    else {
      const stream = bash.executeStreaming('node spam.cjs', 30000, dir);
      let next;
      do { next = await stream.next(); } while (!next.done);
      result = next.value;
    }
    expect(result.success).toBe(true);
    const output = result.output ?? '';
    const saved = output.match(/Full output saved to (.+?) —/);
    expect(saved).not.toBeNull();
    expect(output.length).toBeLessThan(40000);
    expect(readFileSync(saved![1]!, 'utf8')).toBe(full);
    if (process.platform !== 'win32') expect(statSync(saved![1]!).mode & 0o777).toBe(0o600);
    const editor = new TextEditorTool(); editor.setBaseDirectory(dir);
    try { expect((await editor.view(saved![1]!, [60002, 60002])).output).toContain('MIDDLE_ONLY'); }
    finally { editor.dispose(); }
  });

  it('retains stdout and stderr when a command fails', async () => {
    writeFileSync(join(dir, 'fail.cjs'), 'process.stdout.write("out\\n".repeat(10000));process.stderr.write("FAIL_MIDDLE\\n".repeat(10000));process.exitCode=2;');
    const stream = bash.executeStreaming('node fail.cjs', 30000, dir);
    let next;
    do { next = await stream.next(); } while (!next.done);
    const result = next.value;
    expect(result.success).toBe(false);
    const saved = `${result.output ?? ''}\n${result.error ?? ''}`.match(/Full output saved to (.+?) —/);
    expect(saved).not.toBeNull();
    const full = readFileSync(saved![1]!, 'utf8');
    expect(full.match(/out\n/g)).toHaveLength(10000);
    expect(full.match(/FAIL_MIDDLE\n/g)).toHaveLength(10000);
  });

  it('explains the existing directory and the number of files excluded by the glob', async () => {
    writeFileSync(join(dir, 'a.js'), 'needle'); writeFileSync(join(dir, 'b.json'), 'needle');
    const search = new SearchTool(); search.setCurrentDirectory(dir);
    const result = await search.search('absent', { searchType: 'text', includePattern: '*.ts' });
    expect(result.output).toContain('Directory exists:');
    expect(result.output).toContain('2 files excluded by glob/type filters');
  });

  it('explains a missing search directory', async () => {
    const search = new SearchTool(); search.setCurrentDirectory(join(dir, 'missing'));
    const result = await search.search('absent', { searchType: 'text' });
    expect(result.error ?? result.output).toContain('Directory does not exist:');
  });

  it.each(['\\n', '\n'])('literal multiline query %j matches the entire adjacent block', async separator => {
    writeFileSync(join(dir, 'adjacent.js'), 'alpha(1)\nbeta[2]\n');
    writeFileSync(join(dir, 'separated.js'), 'alpha(1)\nother\nbeta[2]\n');
    const search = new SearchTool(); search.setCurrentDirectory(dir);
    const result = await search.search(`alpha(1)${separator}beta[2]`, { searchType: 'text' });
    expect(result).toMatchObject({ success: true, output: expect.stringContaining('adjacent.js') });
    expect(result.output).not.toContain('separated.js');
  });

  it('automatically searches across lines for an escaped newline', async () => {
    writeFileSync(join(dir, 'a.js'), 'alpha\nbeta\ngamma\n');
    const search = new SearchTool(); search.setCurrentDirectory(dir);
    expect(await search.search('alpha\\nbeta', { searchType: 'text', regex: true })).toMatchObject({ success: true, output: expect.stringContaining('a.js') });
  });
});
