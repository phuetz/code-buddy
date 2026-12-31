/**
 * The situations of a saved model with real names of models: who may answer in
 * each terminal, and what a choice made there writes. The expected results are
 * the tables below, written by hand from the rule and not from the code:
 *
 *   a model chosen for a provider serves that provider only; a model named alone
 *   goes where its family fits; a model named for the launch is always accepted.
 *
 * `model-owner-table.test.ts` crosses neutral names, `tests/cli/model-owner-launch.test.ts`
 * starts the real program.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientCommandDispatcher, type ClientCommandContext } from '../../src/commands/client-dispatcher.js';
import { resolveCommandProvider } from '../../src/commands/llm-provider-resolution.js';
import { createProviderCommand } from '../../src/commands/provider.js';
import { previewSessionModel, resolveSessionModel, savedSessionModel } from '../../src/config/session-model.js';
import { findRuntimeProvider, RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { detectConfiguredProvider } from '../../src/utils/configured-provider.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';
import { onWindows } from '../helpers/slow-powershell.js';

/** `custom`: a server that belongs to no known provider. */
type Provider = 'openai' | 'gemini' | 'ollama' | 'claude-cli' | 'custom';
const PROVIDERS: Provider[] = ['openai', 'gemini', 'ollama', 'claude-cli', 'custom'];
const UNKNOWN = 'http://192.0.2.9/v1';

const TERMINALS: Record<Provider | 'none', Record<string, string>> = {
  openai: { OPENAI_API_KEY: 'test' },
  gemini: { GEMINI_API_KEY: 'test' },
  ollama: { OLLAMA_HOST: 'http://127.0.0.1:11434' },
  'claude-cli': { CODEBUDDY_PROVIDER: 'claude-cli' },
  custom: { CODEBUDDY_BASE_URL: UNKNOWN, CODEBUDDY_API_KEY: 'test' },
  none: {},
};
type Terminal = keyof typeof TERMINALS;
const VARIABLES = [...new Set(Object.values(TERMINALS).flatMap(Object.keys))];

/** Where a model named alone goes. */
const GOES_TO: Record<string, Provider[]> = {
  'gpt-6.2-sol': ['openai', 'custom'],
  'gemini-2.5-pro': ['gemini', 'custom'],
  'qwen3:8b': ['ollama', 'custom'],
  // No family: anywhere, but the names of a program are its own.
  'atelier-7': ['openai', 'gemini', 'ollama', 'custom'],
  'gpt-6-luna': ['openai', 'custom'],
  served: ['openai', 'gemini', 'ollama', 'custom'],
};

interface Project { model: string; modelProvider?: Provider }
const PROJECTS: Array<Project | undefined> = [
  undefined,
  { model: 'gpt-6.2-sol', modelProvider: 'openai' },
  { model: 'gemini-2.5-pro', modelProvider: 'gemini' },
  { model: 'qwen3:8b', modelProvider: 'ollama' },
  { model: 'claude-opus-5-5', modelProvider: 'claude-cli' },
  { model: 'atelier-7', modelProvider: 'custom' },
  { model: 'gpt-6.2-sol' }, { model: 'gemini-2.5-pro' }, { model: 'qwen3:8b' }, { model: 'atelier-7' },
];

interface User { provider?: Provider; baseURL?: string; model: string }
/** What each writer leaves: `provider use`, `buddy --setup` (no provider), a file written by hand. */
const USERS: User[] = [
  { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
  { provider: 'gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash-lite' },
  { provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' },
  { provider: 'claude-cli', model: 'claude-sonnet-5-5' },
  { provider: 'custom', baseURL: UNKNOWN, model: 'served' },
  { model: 'gpt-6-luna' },
  { baseURL: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
  { baseURL: UNKNOWN, model: 'served' },
];
const KEPT: Record<Provider, string> = {
  openai: 'gpt-6.1-sol', gemini: 'gemini-3-pro', ollama: 'llama3.2:3b', 'claude-cli': 'claude-cli/kept', custom: 'kept-served',
};

interface Row { isApproved: boolean; project?: Project; user: User; isKept: boolean }
const ROWS: Row[] = USERS.flatMap((user, index) => (index % 2 ? [false] : [true, false]).flatMap(isKept => [
  ...PROJECTS.map(project => ({ isApproved: true, project, user, isKept })),
  { isApproved: false, project: PROJECTS[3], user, isKept },
  { isApproved: false, project: PROJECTS[6], user, isKept },
]));

let home: string;
const userFile = () => join(home, 'user-settings.json');
const projectFile = () => join(home, '.codebuddy/settings.json');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

function useTerminal(terminal: Terminal, isNamed = false): void {
  for (const name of VARIABLES) vi.stubEnv(name, TERMINALS[terminal][name]);
  if (isNamed) vi.stubEnv('CODEBUDDY_PROVIDER', terminal);
}
function prepare({ isApproved, project, user, isKept }: Row): void {
  writeFileSync(userFile(), JSON.stringify({ ...user, ...(isKept ? { providerModels: KEPT } : {}) }));
  writeFileSync(projectFile(), JSON.stringify({ maxRounds: 12, ...project }));
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', isApproved ? 'true' : '');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'model-situations-'));
  mkdirSync(join(home, '.codebuddy'));
  for (const entry of RUNTIME_PROVIDER_CATALOG) {
    for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
  }
  Reflect.deleteProperty(SettingsManager, 'instance');
  getSettingsManager({ userSettingsPath: userFile(), projectSettingsPath: projectFile() });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ models: [{ name: 'gemma4:12b', size: 1024 }] })));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

const goes = (model: string, provider: Provider) => GOES_TO[model]!.includes(provider);

/** Named alone, these names have a home: an unknown server is only a guest. */
const HAS_HOME = ['gpt-6.2-sol', 'gemini-2.5-pro', 'qwen3:8b'];

/** The saved provider, or the one of the saved address: the model typed with it is its own. */
function savedProvider({ user }: { user: User }): Provider | undefined {
  return user.provider ?? (user.baseURL === UNKNOWN ? 'custom' : user.baseURL ? 'openai' : undefined);
}

/** The model that answers at this provider, `default` when nobody chose one. */
function answersAt({ isApproved, project, user, isKept }: Row, provider: Provider): string {
  const owner = savedProvider({ user });
  const own = owner === provider ? user.model : isKept ? KEPT[provider] : undefined;
  const isGuest = provider === 'custom' && project && !project.modelProvider && HAS_HOME.includes(project.model);
  if (isGuest && own) return own;
  if (isApproved && project && (project.modelProvider ? project.modelProvider === provider : goes(project.model, provider))) return project.model;
  return own ?? (!owner && goes(user.model, provider) ? user.model : 'default');
}

/** The provider of a one-shot command: the saved one first, when it can be used from here. */
function commandProvider(row: Row, terminal: Terminal, isNamed: boolean): Terminal {
  const { isApproved, project, user } = row;
  if (isNamed || terminal === 'claude-cli') return terminal;
  if (user.provider === 'ollama') return 'ollama';
  // An Ollama tag that nobody tied to a provider never leaves the machine because of its name.
  const isAlone = isApproved && project && !project.modelProvider;
  if (isAlone && project.model === 'qwen3:8b' && [undefined, 'openai', 'gemini'].includes(savedProvider(row))) return 'ollama';
  return user.provider === 'claude-cli' ? 'claude-cli' : terminal;
}

/** No model: the default of the provider answers. */
const orDefault = (model: string | null | undefined, provider: string | undefined) =>
  !model || model === 'default' ? `${findRuntimeProvider(provider)?.defaultModel}` : model;
const name = (row: Row, ...rest: unknown[]) => JSON.stringify([row.isApproved ? 'approved' : 'not approved', row.project ?? 'no model', row.user, ...(row.isKept ? ['kept'] : []), ...rest]);

describe('the model that answers', () => {
  it('is the same in the preview, the session and the one-shot commands, in every terminal', () => {
    const wrong: string[] = [];
    const check = (label: string, got: unknown, want: unknown) => { if (got !== want) wrong.push(`${label}: got ${String(got)}, want ${String(want)}`); };
    for (const row of ROWS) {
      prepare(row);
      for (const terminal of Object.keys(TERMINALS) as Terminal[]) for (const isNamed of !row.isKept && ['openai', 'gemini', 'ollama'].includes(terminal) ? [false, true] : [false]) {
        useTerminal(terminal, isNamed);
        const label = name(row, terminal, ...(isNamed ? ['named'] : []));
        const provider = terminal === 'none' ? savedProvider(row) : terminal;
        // Without any connection nothing is sent: the choice of the project is only shown.
        const want = provider ? answersAt(row, provider) : row.isApproved && row.project ? row.project.model : row.user.model;
        const detected = detectConfiguredProvider();
        const session = resolveSessionModel({ env: process.env, document: null, ...savedSessionModel(detected?.provider), detected, baseURL: detected?.baseURL });
        check(`${label} session`, orDefault(session.model, provider), orDefault(want, provider));
        if (provider) {
          const preview = previewSessionModel({ document: null });
          check(`${label} preview`, `${preview.provider} ${orDefault(preview.model, provider)}`, `${provider} ${orDefault(want, provider)}`);
        }
        const command = resolveCommandProvider();
        const at = commandProvider(row, terminal, isNamed);
        check(`${label} command`, command && `${command.providerLabel} ${command.model}`, at === 'none' ? null : `${at} ${orDefault(answersAt(row, at), at)}`);
        if (isNamed) check(`${label} named`, resolveCommandProvider({ explicitModel: 'tomorrow' })?.model, 'tomorrow');
      }
    }
    expect(ROWS).toHaveLength(144);
    expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 60).join('\n')}`).toEqual([]);
  }, onWindows(600_000, 300_000));
});

/** A model chosen in each terminal: a name of the family of its provider. */
const CHOICE: Record<Provider, string> = {
  openai: 'gpt-7-nova', gemini: 'gemini-4-flash', ollama: 'mine:8b', 'claude-cli': 'claude-cli/next', custom: 'custom-b',
};
type Action = '/model' | 'provider model';

/** What a choice for `provider` leaves in both files. */
function filesAfter(row: Row, provider: Provider, action: Action, before: { project: Record<string, unknown>; user: Record<string, unknown> }) {
  const { isApproved, project, user, isKept } = row;
  const model = CHOICE[provider];
  // A choice for an unknown server never replaces a name that has a home.
  const isOfProvider = project && (project.modelProvider ? project.modelProvider === provider
    : goes(project.model, provider) && !(provider === 'custom' && HAS_HOME.includes(project.model)));
  const isInProject = isApproved && (project ? isOfProvider : action === '/model');
  const isForUser = action === 'provider model' || !isInProject;
  const own = savedProvider({ user }) === provider ? { model, ...(isKept ? { providerModels: { ...KEPT, [provider]: model } } : {}) }
    : { providerModels: { ...(isKept ? KEPT : {}), [provider]: model } };
  return {
    project: isInProject ? { ...before.project, model, modelProvider: provider } : before.project,
    user: isForUser ? { ...before.user, ...own } : before.user,
  };
}

async function choose(action: Action, provider: Provider): Promise<string | undefined> {
  if (action === 'provider model') {
    await createProviderCommand().exitOverride().parseAsync(['model', CHOICE[provider]], { from: 'user' });
    return CHOICE[provider];
  }
  let running: string | undefined;
  const addresses = { openai: 'https://api.openai.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta', ollama: 'http://127.0.0.1:11434/v1', 'claude-cli': 'claude-cli://local', custom: UNKNOWN };
  const context = {
    agent: {
      getClient: () => ({ getCurrentProvider: () => provider, getBaseURL: () => addresses[provider] }),
      getCurrentModel: () => running, setModel: (model: string) => { running = model; },
    },
    availableModels: [], chatHistory: [], processingStartTime: { current: 0 },
    ...Object.fromEntries(['setChatHistory', 'clearInput', 'setIsProcessing', 'setIsStreaming', 'setTokenCount', 'setProcessingTime'].map(key => [key, () => {}])),
  } as unknown as ClientCommandContext;
  await ClientCommandDispatcher.dispatch(`/model ${CHOICE[provider]}`, context);
  return running;
}

describe('a model chosen in a terminal', () => {
  it.each<Action>(['/model', 'provider model'])('is written by %s for its provider, and nothing else changes', async action => {
    const wrong: string[] = [];
    const check = (label: string, got: unknown, want: unknown) => { if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`); };
    const sorted = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== 'defaultModel' && item !== undefined).sort());
    for (const row of ROWS) for (const provider of PROVIDERS) {
      prepare(row);
      // `/model` runs in a session on a server that only `--base-url` named.
      useTerminal(action === '/model' && provider === 'custom' ? 'none' : provider);
      const label = name(row, provider);
      const before = { project: read(projectFile()), user: read(userFile()) };
      const running = await choose(action, provider);
      check(`${label} running`, running, CHOICE[provider]);
      const want = filesAfter(row, provider, action, before);
      const isShared = row.isApproved && row.project && !row.project.modelProvider && want.project !== before.project;
      check(`${label} project`, sorted(read(projectFile())), sorted(want.project));
      check(`${label} user`, sorted(read(userFile())), sorted(want.user));
      // The model the project named for everyone is replaced; the choice of another provider never is.
      const after = isShared ? { ...row, project: undefined } : row;
      for (const other of PROVIDERS) {
        check(`${label} next session on ${other}`, savedSessionModel(other).settingsModel ?? 'default', other === provider ? CHOICE[provider] : answersAt(after, other));
      }
    }
    expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 40).join('\n')}`).toEqual([]);
  }, onWindows(420_000, 180_000));
});
