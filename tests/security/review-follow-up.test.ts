import { describe, expect, it } from 'vitest';
import { parseBashCommand } from '../../src/security/bash-parser.js';
import { matchAllDangerousPatterns } from '../../src/security/dangerous-patterns.js';
import { scrubValue } from '../../src/security/secret-scrubber.js';

// Built at run time so no token-like text is committed.
const token = `npm_${'a1B2'.repeat(9)}`;
const names = (command: string) => matchAllDangerousPatterns(command, 'bash').map((p) => p.name);

describe('recursive delete of the root or home, however the target is written', () => {
  it.each(['/', '$HOME/', '~/'])('recognizes a current-directory segment at %s', (base) => {
    const check = (suffix: string) => names(['rm', '-r', base + suffix].join(' '));
    expect(check('./*')).toContain('rm-rf-root');
    expect(check('./build')).not.toContain('rm-rf-root');
  });

  it.each([
    'rm -rf $HOME/', 'rm -rf $HOME/*', 'rm -rf ${HOME}/*', 'rm -rf "$HOME"', "rm -rf '/'", 'rm -rf "/"', 'rm -rf //',
    'rm -rf "$HOME"/*', "rm -rf '/'*", 'rm -rf "$HOME/"*', 'rm -rf ~//', 'rm -rf /home/* && ls', 'rm -rf $HOME/.*',
  ])('%s', (command) => { expect(names(command)).toContain('rm-rf-root'); });

  it.each([
    'rm -rf "$HOME/projet/dist"', 'rm -rf ./build', 'rm -rf $HOME/.cache', 'rm -rf "$HOMEDIR"', 'rm -rf /tmp/x', 'rm -rf ~/a',
  ])('not the root: %s', (command) => { expect(names(command)).not.toContain('rm-rf-root'); });
});

describe('errors keep their cause, cleaned', () => {
  type Chained = Error & { cause?: Chained; errors?: Chained[] };
  const clean = (value: Error) => scrubValue(value) as Chained;

  it('cleans a cause that alone holds the secret', () => {
    const cause = new Error(`bad ${token}`);
    const out = clean(new Error('failed', { cause }));
    expect(out.cause?.message).toBeDefined();
    expect(out.cause?.message).not.toContain(token);
    expect(out.cause?.stack).not.toContain(token);
    expect(cause.message).toContain(token);
  });

  it('keeps the cause when the message is cleaned', () => {
    const out = clean(new Error(`bad ${token}`, { cause: new Error('disk full') }));
    expect(out.cause?.message).toBe('disk full');
  });

  it('cleans grouped errors', () => {
    const out = clean(new AggregateError([new Error(token)], 'several'));
    expect(out.errors).toHaveLength(1);
    expect(out.errors![0]!.message).not.toContain(token);
  });

  it('ends on a circular cause, with nothing left readable', () => {
    const first: Chained = new Error(`one ${token}`);
    const second: Chained = new Error(`two ${token}`, { cause: first });
    first.cause = second;
    let out: Chained | undefined = clean(first);
    for (let i = 0; i < 20 && out; i += 1, out = out.cause) expect(out.message).not.toContain(token);
  });

  it('does not hand back a very deep cause as it was', () => {
    let error: Chained = new Error(token);
    for (let i = 0; i < 12; i += 1) error = new Error('wrap', { cause: error });
    let out: Chained | undefined = clean(error);
    for (; out; out = out.cause) expect(out.message).not.toContain(token);
  });

  it('leaves a clean chain as it is', () => {
    const error = new Error('failed', { cause: new Error('disk full') });
    expect(scrubValue(error)).toBe(error);
  });
});

describe('the fallback parser reads past comments and case inside a substitution', () => {
  // The first parse answers before the grammar is loaded.
  const commands = (command: string) => parseBashCommand(command).commands.map((found) => found.command);
  const cases = [
    "echo $(ls # don't\nrm -rf x)",
    "echo $(ls # it's\nrm -rf x # that's\n)",
    "ls # a'\nrm -rf x # b'",
    'echo $(case $a in b) rm -rf x;; esac)',
    'echo "$(case $a in b) rm -rf x;; esac)"',
  ];
  it.each(cases)('%j', (command) => {
    expect(parseBashCommand('ls').usedTreeSitter).toBe(false);
    expect(commands(command)).toContain('rm');
  });

  it('keeps a quoted hash and reads the next line after a comment', () => {
    expect(commands('echo "a # b" # don\'t\nprintf ok')).toContain('printf');
  });

  it.each(['"fix #42"', "'fix #42'"])('keeps one command for a quoted title %s', (title) => {
    expect(commands('git commit -m ' + title)).toEqual(['git']);
  });

  it('reads a case arm after a quoted apostrophe', () => {
    expect(commands('echo $(case $a in "a\'b") printf ok;; esac)')).toContain('printf');
  });

  it.each(['fix edge case $(date +%F)', '$(date +%F) edge case in docs'])('does not parse a title as code: %s', (title) => {
    const parsed = parseBashCommand(`git commit -m "${title}"`);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.commands.map((item) => item.command).sort()).toEqual(['date', 'git']);
  });

  it('does not report a commented command twice', () => {
    expect(commands('ls -la # list')).toEqual(['ls']);
    expect(parseBashCommand('ls # list').commands.some((found) => found.isSubshell)).toBe(false);
  });

  it('says that a case inside a substitution was read loosely', () => {
    expect(parseBashCommand(cases[3]!).warnings.length).toBeGreaterThan(0);
    expect(parseBashCommand('ls # list').warnings).toEqual([]);
  });
});
