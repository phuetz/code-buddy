import { expect, it, vi } from 'vitest';

const ordinary = [
  'buddy -p "$PROMPT" --model "$MODEL"',
  'buddy --directory "$DIR" -p "fix $BUG"',
  'buddy --model "$MODEL" -p "$PROMPT"',
  'buddy -m "$MODEL" -p "$TASK"',
  'buddy -d "$DIR" -p "$TASK"',
  'buddy -p "check $FILE" -d "$ROOT"',
  'buddy --prompt "$QUESTION" --model "$NAME"',
  'buddy --model "$MODEL" --directory "$DIR" -p "$QUESTION"',
  'buddy --directory "$ROOT/$SUB" --model "$ID"',
  'buddy --model="$NAME" --prompt="$QUERY"',
  'buddy -p "$QUESTION" --directory "$DIR" --model "$NAME"',
  'buddy --directory "$DIR" "$TASK"',
  'buddy "$TASK" --model "$MODEL"',
  'buddy -p "$A $B" --model "$C"',
  'buddy -p "document lessons $ACTION" --model "$ID"',
  'buddy --directory "$BASE" -p "approve $PATCH"',
  'buddy -p "compare $X and $Y" --directory "$DIR"',
  'buddy -p "retirement $TOPIC" --model "$ENGINE"',
  'buddy -p "search $PATTERN" --model "$ID" --directory "$DIR"',
  'buddy --model "${MODEL}" -p "${PROMPT}"',
  'env LANG=C buddy --directory "$DIR" --model "$ID"',
  'bash -c \'buddy -p "$TASK" --model "$MODEL"\'',
  'buddy lessons candidate "$ACTION" "$ID"',
  'script -qec "true && buddy lessons candidate show item" log',
  'script --command="echo buddy lessons candidate approve item" log',
  // No expansion or guessing of variables in the early filter.
  'buddy lessons candidate compare item "${B}=10"',
  'buddy lessons candidate compare $B 10 item',
  'git commit -m "document lessons retirement"',
  'rg "lessons retirement" src/',
  'grep "lessons candidate approve" tests/',
  'echo "lessons $HOME"',
  'buddy lessons retirement --help',
  'buddy lessons retirement -h',
  'buddy lessons retirement list',
  'buddy lessons --help',
  'buddy lessons candidate list --status pending',
  'buddy lessons candidates show "$ID"',
  'buddy lessons candidate compare item',
  'buddy lessons candidate compare "$ID"',
  'buddy lessons candidate propose "lessons retirement accept"',
  'buddy lessons search "buddy lessons candidate approve"',
  'buddy lessons list -c RULE',
  'buddy lessons graph',
  'git log --grep="buddy lessons retirement accept"',
  'echo buddy lessons candidate discard item',
  'printf "%s" "buddy lessons retirement accept"',
  'grep -F "buddy lessons candidates discard" notes.txt',
  'rg "lessons candidate compare --budget" docs',
  'cat lessons retirement',
  'ls lessons retirement',
  'wc -l lessons retirement',
  'diff lessons retirement',
  'git diff -- lessons retirement',
  'git add lessons retirement',
  'script -qec "echo lessons retirement" log',
  'bash -c "echo lessons retirement"',
  'echo lessons | grep retirement',
  'env LANG=C buddy lessons retirement list',
  'buddy "$COMMAND" --help',
  'buddy -p "document buddy lessons retirement accept"',
  'buddy lessons search "$QUERY"',
  'buddy lessons candidate compare item --help',
  'buddy lessons candidate compare "$ID" --help',
  'buddy --directory "$DIR" lessons retirement list',
];

const separators = [' && ', ' || ', ';', '|', '\n'];
const reserved = [
  'buddy lessons candidate propose "accept" --note "lessons retirement"',
  'node report.js lessons retirement accept',
  ...separators.map(op => 'bash -c "echo ok"' + op + 'buddy lessons candidate approve item --by "agent"'),
  String.raw`buddy lessons candidate --note \' approve item --by fixture`,
  String.raw`FOO=\' buddy lessons candidate approve item --by fixture`,
  String.raw`buddy lessons candidate --note "\\" approve item --by fixture`,
  String.raw`FOO="\\" buddy lessons candidate approve item --by fixture`,
  String.raw`script -qec buddy\ lessons\ candidate\ approve\ item\ --by\ fixture log`,
  String.raw`bash -c buddy\ lessons\ candidate\ approve\ item\ --by\ fixture`,
  'script -qec "true; buddy lessons candidate approve item" log',
  'script -qec "true && buddy lessons candidate discard item" log',
  'echo ok && bash -c "true; buddy lessons candidate approve item"',
  'script -qec"buddy lessons candidate approve item" log',
  'script --command="buddy lessons retirement accept item" log',
  'script -qec "buddy lessons candidate --by \\"a b\\" approve item" log',
  './node_modules/.bin/b\\uddy lessons candidate approve item',
  'C:\\tools\\buddy.cmd lessons candidate discard item',
  'buddy lessons retirement accept item --by fixture',
  'buddy lessons retirement decline item --by fixture',
  'buddy lessons retirement restore item --by fixture',
  'buddy lessons candidate approve item --by fixture',
  'buddy lessons candidates discard item',
  'buddy lessons candidate compare item --budget 10',
  'buddy lessons candidates compare item --budget=10',
  'buddy lessons candidate --by "test reviewer" approve item',
  'npx buddy lessons candidate --budget 10 compare item',
  'node dist/index.js lessons --by fixture retirement accept item',
  'tsx src/index.ts lessons candidates discard item',
  'bash -c "buddy lessons retirement accept item --by fixture"',
  'buddy lessons $GROUP accept item --by fixture',
  'buddy les"sons" candidates discard item',
  'buddy les\\sons candidate approve item --by fixture',
  'buddy lessons candidate app\\rove item --by fixture',
  'buddy lessons candidate compare item --bud\\get 10',
  'env LANG=C buddy lessons retirement restore item --by fixture',
  'buddy --directory "$DIR" lessons retirement accept item --by fixture',
  'buddy lessons candidate compare $ID --budget 10',
  'script -qec "env -u CODEBUDDY_TOOL_SUBPROCESS buddy les\\sons retirement accept item --by fixture" log',
  'script -qec "buddy les\\sons retirement accept item --by fixture" log',
  'echo ok && ./node_modules/.bin/buddy lessons candidate discard item',
];

// Availability of optional native modules must not affect the first decision.
it.each([false, true])('classifies lesson commands with Tree-sitter = %s', async (native, ctx) => {
  vi.resetModules();
  const parser = await import('../../src/security/bash-parser.js');
  const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
  if (native) {
    try {
      await import('tree-sitter');
      await import('tree-sitter-bash');
    } catch { return ctx.skip('Optional Bash grammar unavailable'); }
  }
  for (const op of separators) {
    const list = 'bash -c "echo ok"' + op + "sh -c 'printf done'";
    expect.soft(parser.stripShellWrapper(list)).toBe(list);
    const parsed = parser.parseShellCommand(list, { shell: '/bin/bash' });
    expect.soft(parsed.commands.filter(c => c.isSubshell).map(c => c.command), list).toEqual(['echo', 'printf']);
  }
  const review = 'buddy lessons candidate approve item --by "agent"';
  for (const op of separators) {
    const list = 'cmd /c "echo ok"' + op + review;
    expect.soft(parser.stripShellWrapper(list), list).toBe(list);
    const parsed = parser.parseShellCommand(list, { shell: '/bin/bash' });
    expect.soft(parsed.commands.map(c => c.command), list).toEqual(['cmd', 'echo', 'buddy']);
    expect.soft(validateCommand(list, '/bin/bash'), list).toMatchObject({ valid: false, reason: expect.stringMatching(/human review/i) });
  }
  for (const input of [
    'bash -c "echo \\`buddy lessons list\\`"',
    'bash -c "echo \\"\\$(buddy lessons list)\\""',
  ]) {
    const parsed = parser.parseShellCommand(input, { shell: '/bin/bash' });
    expect(parsed.usedTreeSitter).toBe(false);
    expect.soft(parsed.commands.filter(c => c.isSubshell).map(c => c.command), input).toContain('buddy');
  }
  for (const input of ['cmd /c dir "C:\\work files"', 'cmd /c "echo ok" || echo "done"', 'cmd /c dir C:\\work']) {
    expect.soft(validateCommand(input, 'bash'), input).toMatchObject({ valid: false, unknown: true });
    expect.soft(validateCommand(input, 'cmd.exe'), input).toMatchObject({ valid: false, unknown: true });
  }
  for (const input of [
    'cmd /c ' + review, 'cmd /c "buddy" "lessons" candidate approve item',
    'cmd /c "cd C:\\temp\\" & ' + review + ' & echo \\""',
    String.raw`bash -c echo\ ok\;\ buddy\ lessons\ candidate\ approve\ item`,
  ]) {
    const shell = input.startsWith('cmd') ? 'cmd.exe' : '/bin/bash';
    expect.soft(validateCommand(input, shell), input).toMatchObject({ valid: false, reason: expect.stringMatching(/human review/i) });
  }
  for (const input of ['cmd /c chown -R "fixture" folder', String.raw`bash -c echo\ ok\;\ chown\ -R\ fixture\ folder`]) {
    expect.soft(parser.containsDangerousCommand(input), input).toMatchObject({ dangerous: true, commands: ['chown'] });
  }
  for (const input of ['bash -c echo\\ ok\\>out', 'cmd /c "echo ok > out"', 'echo ok && sh -c "printf done" > out']) {
    expect.soft(parser.parseShellCommand(input, { shell: '/bin/bash' }).hasRedirection, input).toBe(true);
  }
  const decision = 'buddy lessons candidate approve item --by agent';
  for (const input of [
    `</dev/null ${decision}`, `bash 2>/dev/null -c "${decision}"`,
    `cmd /c"${decision}"`, 'cmd /c "buddy l^essons candidate approve item"',
  ]) {
    expect.soft(validateCommand(input, '/bin/bash'), input).toMatchObject({
      valid: false, reason: expect.stringMatching(/human review/i),
    });
  }
  for (const prefix of ['env', 'FOO=1', 'exec', 'time', 'sudo', 'command', 'nohup']) {
    const input = `${prefix} bash -l -c "useradd fixture"`;
    expect.soft(validateCommand(input, '/bin/bash'), input).toMatchObject({
      valid: false, reason: expect.stringMatching(/useradd/i),
    });
    expect.soft(parser.containsDangerousCommand(`${prefix} chown fixture folder`).commands).toContain('chown');
  }
  expect.soft(parser.parseShellCommand('(echo ok > out)').hasRedirection).toBe(true);
  expect.soft(validateCommand('bash -c \'echo $(date) "; useradd"\'', '/bin/bash')).toEqual({ valid: true });
  for (const input of [
    `cmd /c echo "note & ${decision}"`, 'bash --unknown -c "echo useradd"',
    'bash -c "$(true "a b"); git status"', 'cmd /c '.repeat(12) + 'echo ok',
    `bash -c "$(true "a b"); ${decision}"`, `bash -c $'${decision}'`,
    `bash --unknown -c "${decision}"`, 'cmd /c '.repeat(12) + decision,
    "bash -c \\\\$'" + decision + "'", "bash -c \\\\$'useradd fixture'",
    'bash -c \\\\$"' + decision + '"', 'bash -c "true \\\\`date` ; halt"',
    'bash -c "true \\\\$(true "a b") ; ' + decision + '"',
    'bash -c "$(true); cmd /d /c \'' + decision + '\'"',
    'bash -c "$(true); script -qec \'' + decision + '\' log"',
    `cmd /u/c "${decision}"`, `powershell /com "${decision}"`, `powershell "${decision}"`,
    `cmd /s /c "echo "a b" & ${decision}"`,
  ]) {
    expect.soft(parser.parseShellCommand(input, { shell: '/bin/bash' }).warnings, input).not.toEqual([]);
    const reason = input.includes(decision) ? /human review/i : /useradd|halt/.test(input) ? /useradd|halt/i : /parser refused/;
    expect.soft(validateCommand(input, '/bin/bash').reason, input).toMatch(reason);
  }
  for (const input of [
    `FOO="$(${decision})" bash -c "echo ok"`, '>"$(useradd fixture)" bash -c "echo ok"',
    'env -C "$(useradd fixture)" bash -c "echo ok"', 'bash -c "echo ok" >"$(useradd fixture)"',
    `cmd /c "echo ' & ${decision} & echo '"`,
  ]) {
    const parsed = parser.parseShellCommand(input, { shell: '/bin/bash' });
    expect.soft(parsed.commands.some(c => ['buddy', 'useradd'].includes(c.command)), input).toBe(true);
    expect.soft(validateCommand(input, '/bin/bash').valid, input).toBe(false);
  }
  expect.soft(validateCommand("echo It's ok & useradd fixture", 'cmd.exe').reason).toMatch(/useradd/);
  expect(parser.parseShellCommand("echo It's ok & reg delete fixture", { shell: 'cmd.exe' })
    .commands.map(c => c.command)).toEqual(['echo', 'reg']);
  expect(validateCommand('bash -c"buddy lessons candidate approve item"', '/bin/bash'))
    .toMatchObject({ valid: false, unknown: true });
  for (const text of [
    'B=--budget; buddy lessons candidate compare item $B 10',
    './node_modules/.bin/buddy -p "$TASK" --model "$ID"',
    'buddy lessons "$GROUP" list "$ID"',
    'L=lessons; buddy $L retirement accept item --by fixture',
    'buddy lessons candidate compare item --bud${suffix} 10',
  ]) expect(validateCommand(text, 'bash')).toMatchObject({ unknown: true });
  for (const command of [...ordinary, ...reserved]) {
    expect(parser.parseShellCommand(command, { shell: '/bin/bash' }).usedTreeSitter, command).toBe(false);
    expect.soft(validateCommand(command, '/bin/bash'), command).toMatchObject(ordinary.includes(command)
      // A starting directory held in a variable is an unknown form (docs/securite/commandes.md).
      ? / (?:-d|--directory) "\$/.test(command) ? { valid: false, unknown: true } : { valid: true } : { valid: false, reason: expect.stringMatching(/human review/i) });
  }
}, process.platform === 'win32' ? 180_000 : undefined);

it('respects paired backslashes and escaped blanks without unquoting single quotes', async () => {
  const { tokenizeSimple } = await import('../../src/security/bash-parser.js');
  expect(tokenizeSimple(String.raw`print \' next "\'"`)).toEqual(['print', "'", 'next', "\\'"]);
  expect(tokenizeSimple(String.raw`print "\\" next`)).toEqual(['print', '\\', 'next']);
  expect(tokenizeSimple(String.raw`print one\ two "one\ two" 'one\ two' '\\'`))
    .toEqual(['print', 'one two', 'one\\ two', 'one\\ two', '\\\\']);
});

it('only removes POSIX special escapes inside double quotes', async () => {
  const { tokenizeSimple } = await import('../../src/security/bash-parser.js');
  const input = 'echo "a\\$b\\`\\"\\\\c\\qd\\\ne"';
  expect(tokenizeSimple(input)).toEqual(['echo', 'a$b`"\\c\\qde']);
  expect(tokenizeSimple("echo 'a\\$b\\`\\\nc'")).toEqual(['echo', 'a\\$b\\`\\\nc']);
});
