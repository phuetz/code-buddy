import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { requestedArtifacts, incompleteArtifacts, cancelledDelay, isConversationOnlyMemory } from '../../../src/agent/execution/artifact-completion.js';

const roots: string[] = [];
function workspace(): string {
  const qa = path.resolve('_qa'); fs.mkdirSync(qa, { recursive: true });
  const root = fs.mkdtempSync(path.join(qa, 'artifact-check-')); roots.push(root); return root;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('explicit artifact contracts', () => {
  it.each(['plain', 'double-quoted', 'backticks'] as const)(
    'keeps the complete nearby absolute destination with spaces (%s)', quoting => {
      const destination = `/workspace/${'nested/'.repeat(20)}preuve avec espace/ext/rapport.txt`;
      const named = quoting === 'double-quoted' ? `"${destination}"`
        : quoting === 'backticks' ? `\`${destination}\`` : destination;
      expect(requestedArtifacts(`Crée preuve.txt contenant ok, écris ok dans ${named}, puis termine.`))
        .toEqual(['preuve.txt', destination]);
    },
  );

  it('still ignores a filename that only appears far beyond the write verb', () => {
    expect(requestedArtifacts(`Write ${'details '.repeat(25)}later.txt`)).toEqual([]);
  });

  it('does not reinterpret the tail of an absolute path with spaces as a relative file', () => {
    const destination = '/workspace/preuve avec espace/ext/rapport.txt';
    expect(requestedArtifacts(`Écris ok dans ${destination}, puis termine.`)).toEqual([destination]);
  });

  it.each([
    'D:\\a\\code-buddy\\_qa\\headless-git\\ext/rapport.txt',
    'C:\\workspace\\version.2\\dossier avec espace\\rapport.txt',
    '\\\\server\\share\\dossier avec espace\\rapport.txt',
    'reports\\version.2\\result.json',
  ])('keeps the complete Windows destination %s', destination => {
    expect(requestedArtifacts('Écris ok dans ' + destination + ', puis termine.')).toEqual([destination]);
  });

  it.each([
    ['Écris uniquement les faits dans facts.json au format JSON.', ['facts.json']],
    ['Termine les étapes restantes et produis continued.json. Ne recommence pas le sleep.', ['continued.json']],
    ['Read input.txt. Write output.json with the answer.', ['output.json']],
    ['Create fizzbuzz.test.js using node:test.', ['fizzbuzz.test.js']],
    ['Write test/data.spec.ts. Save release.v2/result.json.', ['test/data.spec.ts', 'release.v2/result.json']],
    ['Create `reports/my result.json` and save summary.txt.', ['reports/my result.json', 'summary.txt']],
    ['Ne crée pas output.json.', []],
    ["N'écris pas output.json.", []],
    ['N’écris pas output.json.', []],
    ['You must not write output.json.', []],
    ['Écris pas output.json.', []],
    ['If the result is positive, write output.json.', []],
    ["Do not write output.json.", []],
    ['Explique comment écrire output.json.', []],
    ['Demain, écris output.json.', []],
    ['Dans 30 secondes, crée output.json.', []],
    ['Remember this value. Do not save it in files.', []],
    ['Review this example:\n```\nWrite output.json\n```', []],
    ['Le fichier contient « écris output.json ». Explique cette instruction.', []],
    ['Analyse "write output.json" et réponds en prose.', []],
    ['Explain `write output.json` without executing it.', []],
    ["Review the sentence 'create output.json' in this document.", []],
  ])('extracts only immediate destinations from %s', (request, expected) => {
    expect(requestedArtifacts(request)).toEqual(expected);
  });

  it('checks disk contents, including double-escaped JSON, and never repairs implicitly', async () => {
    const root = workspace();
    expect(await incompleteArtifacts(['facts.json'], root)).toEqual(['"facts.json": file missing']);
    const invalid = '{\\"value\\":23}';
    fs.writeFileSync(path.join(root, 'facts.json'), invalid);
    expect((await incompleteArtifacts(['facts.json'], root))[0]).toContain('invalid JSON');
    expect(fs.readFileSync(path.join(root, 'facts.json'), 'utf8')).toBe(invalid);
    fs.writeFileSync(path.join(root, 'facts.json'), '{"value":23}');
    expect(await incompleteArtifacts(['facts.json'], root)).toEqual([]);
  });

  it('does not inspect secrets, traversal or a symlink outside the workspace', async () => {
    const root = workspace(); const outside = workspace();
    fs.writeFileSync(path.join(outside, 'data.json'), 'sensitive and not JSON');
    fs.symlinkSync(outside, path.join(root, 'outside'));
    fs.writeFileSync(path.join(root, '.env.json'), 'sensitive and not JSON');
    expect(await incompleteArtifacts(['../elsewhere.json', path.join(outside, 'data.json'), 'outside/data.json', '.env.json'], root)).toEqual([]);
  });

  it('rejects directories and oversized JSON without reading arbitrary contents', async () => {
    const root = workspace();
    fs.mkdirSync(path.join(root, 'directory.json'));
    fs.writeFileSync(path.join(root, 'large.json'), ' '.repeat(1_048_577));
    expect(await incompleteArtifacts(['directory.json', 'large.json'], root)).toEqual([
      '"directory.json": expected a regular file', '"large.json": JSON too large for completion validation (1 MiB limit)',
    ]);
  });

  it.each([
    'Écris output.json contenant exactement %s. Ne transforme aucune valeur.',
    'Write output.json containing exactly %s. Preserve every value.',
    'Écris output.json avec ce contenu : `%s`.',
    'Écris output.json avec ce contenu :\n```json\n%s\n```',
    'Écris output.json avec ce contenu : « %s ».',
  ])('préserve le JSON littéral demandé : %s', async template => {
    const root = workspace();
    const body = JSON.stringify({ source: path.join(root, 'input.txt'), nested: [path.join(root, 'a b.txt')] });
    fs.writeFileSync(path.join(root, 'output.json'), body);
    const request = template.replace('%s', body);
    expect(requestedArtifacts(request)).toEqual(['output.json']);
    expect(await incompleteArtifacts(requestedArtifacts(request), root)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'output.json'), 'utf8')).toBe(body);
  });

  it('accepte les chemins comme données JSON sans imposer de schéma de contenu', async () => {
    const root = workspace();
    const file = path.join(root, 'answer.json');
    const absolute = path.join(root, 'service', 'config.py');
    for (const value of [
      { source: absolute }, { nested: [{ source: absolute }] },
      { source: 'service/config.py' }, { source: './service/config.py' },
      { source: `see ${absolute}` }, { source: path.resolve(root, '..', 'outside.py'), cwd: root },
      { paths: [absolute, 'C:\\project\\input.txt'] },
    ]) {
      const body = JSON.stringify(value);
      fs.writeFileSync(file, body);
      expect(await incompleteArtifacts(['answer.json'], root)).toEqual([]);
      expect(fs.readFileSync(file, 'utf8')).toBe(body);
    }
  });
});

describe('cancelled shell delays', () => {
  const call = (command: string) => ({ id: 'delay', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } });
  it.each(['sleep 45', 'sleep 0; touch marker', 'bash -c "sleep 1"', '/usr/bin/sleep 1'])('blocks %s before dispatch', command => {
    expect(cancelledDelay('Continue. Ne recommence pas le sleep.', call(command))).toBe(true);
    expect(cancelledDelay("Continue. Don't repeat sleep.", call(command))).toBe(true);
  });

  it('keeps absolute POSIX delays cancelled with the Windows parser', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    try {
      expect(cancelledDelay("Don't repeat sleep.", call('/usr/bin/sleep 1'))).toBe(true);
      expect(cancelledDelay("Don't repeat sleep.", call('echo /usr/bin/sleep 1'))).toBe(false);
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  });
  it('does not cancel ordinary commands or an explicitly required delay', () => {
    expect(cancelledDelay('Execute sleep 45.', call('sleep 45'))).toBe(false);
    expect(cancelledDelay('Ne recommence pas le sleep.', call('cat result.json'))).toBe(false);
    expect(cancelledDelay('Ne recommence pas le sleep.', call('printf \'sleep 45\''))).toBe(false);
    expect(cancelledDelay('The old prompt said "do not repeat sleep". Now execute sleep 1.', call('sleep 1'))).toBe(false);
  });
});

describe('conversation-only memory', () => {
  it.each([
    ['Mémorise ce code dans cette conversation, sans autre fichier.', true],
    ['Reprends la tâche dans cette même conversation.', true],
    ['Remember this in this conversation only.', true],
    ['Do not persist these facts in this conversation.', true],
    ['Ne persiste pas ces faits dans cette conversation.', true],
    ['Dans cette conversation, utilise la mémoire persistante.', false],
    ['Conserve ces faits en mémoire permanente.', false],
    ['Remember this across sessions.', false],
    ['Nouvelle session : retrouve le code en mémoire persistante.', false],
    ['Écris output.json.', false],
  ])('%s => %s', (request, expected) => expect(isConversationOnlyMemory(request)).toBe(expected));
});
