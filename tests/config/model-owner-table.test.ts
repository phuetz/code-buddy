/**
 * One rule for every reader: a model with an owner serves that provider only, a
 * model named for the command is always accepted. Crosses the approval of the
 * project, the owner of its model, the saved provider, a model kept next to it and
 * the provider of the terminal, then compares the preview, the decision of a
 * session and the one-shot commands. The names here have no family: real ones, and
 * what each choice writes, are in `model-owner-situations.test.ts`; the real
 * launches in `tests/cli/model-owner-launch.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCommandProvider } from '../../src/commands/llm-provider-resolution.js';
import { previewSessionModel, resolveSessionModel, savedSessionModel } from '../../src/config/session-model.js';
import { findRuntimeProvider } from '../../src/providers/provider-catalog.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';
import { detectConfiguredProvider } from '../../src/utils/configured-provider.js';

const TERMINALS: Record<string, Record<string, string>> = {
  openai: { OPENAI_API_KEY: 'test' },
  gemini: { GEMINI_API_KEY: 'test' },
  ollama: { OLLAMA_HOST: 'http://127.0.0.1:11434' },
};
const PROVIDERS = Object.keys(TERMINALS);
/** `alone`: the project names a model without saying for which provider. */
const OWNERS = [undefined, 'alone', ...PROVIDERS];

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'model-owner-'));
  mkdirSync(join(home, '.codebuddy'));
  Reflect.deleteProperty(SettingsManager, 'instance');
  getSettingsManager({ userSettingsPath: join(home, 'user-settings.json'), projectSettingsPath: join(home, '.codebuddy/settings.json') });
});
afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

interface Row { approved: boolean; owner?: string; saved?: string; kept: boolean; terminal: string }

function prepare({ approved, owner, saved, kept, terminal }: Row, isNamed: boolean): void {
  writeFileSync(join(home, 'user-settings.json'), JSON.stringify({
    ...(saved ? { provider: saved } : {}), model: 'user-model',
    ...(kept ? { providerModels: Object.fromEntries(PROVIDERS.map(id => [id, `kept-${id}`])) } : {}),
  }));
  writeFileSync(join(home, '.codebuddy/settings.json'), JSON.stringify(owner
    ? { model: 'project-model', ...(owner === 'alone' ? {} : { modelProvider: owner }) } : { maxRounds: 12 }));
  vi.unstubAllEnvs();
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', approved ? 'true' : '');
  for (const [name, value] of Object.entries(TERMINALS[terminal]!)) vi.stubEnv(name, value);
  if (isNamed) vi.stubEnv('CODEBUDDY_PROVIDER', terminal);
}

/** Written apart from the code: who may answer on this provider, in order. */
function expected({ approved, owner, saved, kept }: Row, provider: string): string {
  if (approved && (owner === 'alone' || owner === provider)) return 'project-model';
  if (saved === provider) return 'user-model';
  if (kept) return `kept-${provider}`;
  return saved ? 'default' : 'user-model';
}
const shown = (model: string | null | undefined, provider: string) =>
  !model || model === findRuntimeProvider(provider)?.defaultModel ? 'default' : model;

const projectCases = [true, false].flatMap(approved => OWNERS.map(owner => ({ approved, owner })));

describe('the owner of a model', () => {
  // Keep the full cross-product, with a separate timeout for each project
  // trust/owner pair. Each row rereads real settings files several times.
  it.each(projectCases)('agrees across preview, session and commands ($approved, $owner)', ({ approved, owner }) => {
    const rows: Row[] = [undefined, ...PROVIDERS].flatMap(saved =>
      [false, true].flatMap(kept => PROVIDERS.map(terminal => ({ approved, owner, saved, kept, terminal }))));
    const wrong: string[] = [];
    for (const row of rows) for (const isNamed of [true, false]) {
      prepare(row, isNamed);
      const { terminal } = row;
      const detected = detectConfiguredProvider();
      const session = resolveSessionModel({ env: process.env, document: null, ...savedSessionModel(detected?.provider), detected, baseURL: detected?.baseURL });
      const preview = previewSessionModel({ document: null });
      const command = resolveCommandProvider();
      // Without a named provider, a one-shot command starts from the saved one when it can be
      // used here: the local runtime. The keys of the others are not in this terminal.
      const at = !isNamed && row.saved === 'ollama' ? 'ollama' : terminal;
      const got = {
        preview: `${preview.provider} ${shown(preview.model, terminal)}`,
        session: `${detected?.provider} ${shown(session.model, terminal)}`,
        command: `${command?.providerLabel} ${shown(command?.model, at)}`,
      };
      const want = {
        preview: `${terminal} ${expected(row, terminal)}`,
        session: `${terminal} ${expected(row, terminal)}`,
        command: `${at} ${expected(row, at)}`,
      };
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${JSON.stringify({ ...row, isNamed })}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
      const named = resolveCommandProvider({ explicitModel: 'tomorrow' });
      if (named?.model !== 'tomorrow') wrong.push(`${JSON.stringify({ ...row, isNamed })}: refused the model named for the command`);
    }
    expect(rows).toHaveLength(24);
    expect(wrong, `${wrong.length} differences`).toEqual([]);
  }, 60_000);

  it('serves the saved connection when no provider is found', () => {
    for (const saved of [undefined, 'openai']) for (const owner of ['ollama', 'openai', 'alone']) {
      prepare({ approved: true, owner, saved, kept: false, terminal: 'openai' }, false);
      vi.stubEnv('OPENAI_API_KEY', '');
      expect(savedSessionModel().settingsModel, `${saved} ${owner}`).toBe(saved === 'openai' && owner === 'ollama' ? 'user-model' : 'project-model');
    }
  });
});
