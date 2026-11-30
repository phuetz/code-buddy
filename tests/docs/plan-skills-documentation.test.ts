import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.resolve(file), 'utf8');
describe('M-010 ten audited documentation passages', () => {
  const guides = ['AGENTS.md', 'CLAUDE.md'];
  it('names the Agy CLI strategy in both agent guides', () => {
    for (const file of guides) expect(read(file)).toContain('AgyCliProvider');
  });
  it('uses a reproducible provider inventory instead of a frozen provider count', () => {
    for (const file of guides) {
      expect(read(file)).not.toMatch(/\b(?:15|64) providers/);
      expect(read(file)).toContain('scripts/generate-catalog.ts --json');
    }
  });
  it('does not advertise the obsolete approximate tool count', () => {
    for (const file of guides) expect(read(file)).not.toMatch(/~(?:110|198) tool/);
  });
  it.each(['441', '1985'])('replaces codebuddy-agent line %s with a symbol reference', line => {
    for (const file of guides) expect(read(file)).not.toContain(`codebuddy-agent.ts:${line}`);
  });
  it('replaces the removed handler selfie line with its module reference', () => {
    expect(read('CLAUDE.md')).not.toContain('handler.ts:620');
    expect(read('docs/companion-guide.md')).toContain('src/companion/lisa-selfie.ts');
  });
  it('describes selfie requests as opt-out', () => {
    expect(read('docs/companion-guide.md')).toMatch(/opt-out[^\n]+CODEBUDDY_LISA_SELFIE=false/);
  });
  it('documents the actual validate stages', () => {
    for (const file of guides) expect(read(file)).toMatch(/npm run validate[^\n]+check:pack/);
  });
  it('uses the implemented auto-reconnect spelling', () => {
    expect(read('docs/getting-started.md')).toContain('--auto-reconnect');
    expect(read('src/commands/handlers/fleet-handler.ts')).toContain("arg === '--auto-reconnect'");
  });
  it('links the minimal fleet checklist to an existing published guide', () => {
    expect(read('docs/fleet-guide.md')).not.toMatch(/\]\(archive\/internal\/reprise\//);
    expect(read('docs/fleet-guide.md')).toContain('](getting-started.md#fleet');
  });
});

it('reprise M-010 — retire aussi les comptes figés des trois autres pages maintenues', () => {
  for (const file of ['docs/faq.md', 'docs/launch-kit.md', 'docs/tools-reference.md']) {
    expect(read(file), file).not.toMatch(/(?:15 providers|~110 tools|27K\+? tests|~30k tests)/i);
    expect(read(file)).toContain('scripts/generate-catalog.ts --json');
  }
});
