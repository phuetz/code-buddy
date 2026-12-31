/**
 * Every command that writes a model, crossed with every launch that reads it after:
 * the choice answers where it was made, and every other provider answers as before.
 * The state and what each command does to it are written by hand, not read from the
 * code. `model-owner-situations.test.ts` has the files that each choice leaves.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { getEnhancedCommandHandler, resetEnhancedCommandHandler } from '../../src/commands/enhanced-command-handler.js';
import { dispatchSlashPrompt } from '../../src/commands/headless-slash.js';
import { resolveCommandProvider } from '../../src/commands/llm-provider-resolution.js';
import { createProviderCommand } from '../../src/commands/provider.js';
import { saveKeyAndAddress, saveProvider } from '../../src/config/saved-key.js';
import { getConfigManager } from '../../src/config/toml-config.js';
import { menuModels } from '../../src/config/model-choices.js';
import { connectionAt, launchModel, previewSessionModel, savedSessionModel } from '../../src/config/session-model.js';
import { findRuntimeProvider, RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { CredentialManager, getCredentialManager } from '../../src/security/credential-manager.js';
import { detectConfiguredProvider } from '../../src/utils/configured-provider.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';
import { getProviderGuide, persistProviderSelection } from '../../src/wizard/onboarding.js';

type Provider = 'openai' | 'gemini' | 'grok' | 'ollama' | 'claude-cli' | 'custom';
/** Sixty situations through real files: a busy Windows runner took 60 s, then over 120 s, for the same work. */
const TIMEOUT = process.platform === 'win32' ? 360_000 : 120_000;
const UNKNOWN = 'http://192.0.2.9/v1';
const ADDRESS: Record<Provider, string> = {
  openai: 'https://api.openai.com/v1', gemini: 'https://generativelanguage.googleapis.com/v1beta', grok: 'https://api.x.ai/v1',
  ollama: 'http://127.0.0.1:11434/v1', 'claude-cli': 'claude-cli://local', custom: UNKNOWN,
};
const TERMINAL: Record<Provider, Record<string, string>> = {
  openai: { OPENAI_API_KEY: 'test' }, gemini: { GEMINI_API_KEY: 'test' }, grok: { GROK_API_KEY: 'test' },
  ollama: { OLLAMA_HOST: 'http://127.0.0.1:11434' }, 'claude-cli': { CODEBUDDY_PROVIDER: 'claude-cli' },
  custom: { CODEBUDDY_BASE_URL: UNKNOWN, CODEBUDDY_API_KEY: 'test' },
};
const PROVIDERS = Object.keys(TERMINAL) as Provider[];
const VARIABLES = [...new Set(Object.values(TERMINAL).flatMap(Object.keys))];

/** Where a model named alone goes, by its family. */
const GOES_TO: Record<string, Provider[]> = {
  'gpt-6.2-sol': ['openai', 'custom'], 'gpt-6-luna': ['openai', 'custom'], 'qwen3:8b': ['ollama', 'custom'],
  'grok-4-latest': ['grok', 'custom'], 'atelier-7': ['openai', 'gemini', 'ollama', 'custom'], tomorrow: ['openai', 'gemini', 'ollama', 'custom'],
};
/** Named alone, an unknown server gets them only when nothing was chosen for it, and never replaces them. */
const HAS_HOME = ['gpt-6.2-sol', 'gpt-6-luna', 'qwen3:8b', 'grok-4-latest'];

interface State {
  project?: { model: string; provider?: Provider };
  choices: Partial<Record<Provider, string>>;
  alone?: string;
  connection?: Provider;
  /** The model alone is written where the one of the connection goes: a choice made there replaces it. */
  isLeftover?: boolean;
}
type Files = { user?: object; project?: object };
/** A file, and what it says. */
const SETTINGS: Array<[string, object | undefined, Omit<State, 'project'>]> = [
  ['no file', undefined, { choices: {} }],
  ['an empty profile', {}, { choices: {} }],
  ['a provider', { provider: 'openai', baseURL: ADDRESS.openai, model: 'gpt-6-luna' }, { choices: { openai: 'gpt-6-luna' }, connection: 'openai' }],
  ['a local runtime', { provider: 'ollama', baseURL: ADDRESS.ollama, model: 'gemma4:12b' }, { choices: { ollama: 'gemma4:12b' }, connection: 'ollama' }],
  ['a known address without a provider', { baseURL: ADDRESS.openai, model: 'gpt-6-luna' }, { choices: { openai: 'gpt-6-luna' }, connection: 'openai' }],
  ['an unknown address without a provider', { baseURL: UNKNOWN, model: 'served' }, { choices: { custom: 'served' }, connection: 'custom' }],
  ['an unknown address with an Ollama tag', { baseURL: UNKNOWN, model: 'qwen3:8b' }, { choices: { custom: 'qwen3:8b' }, connection: 'custom' }],
  ['an unknown address without a model', { baseURL: UNKNOWN }, { choices: {}, connection: 'custom' }],
  ['the xAI address of an older version', { baseURL: ADDRESS.grok, model: 'qwen3:8b' }, { choices: {}, alone: 'qwen3:8b', connection: 'grok' }],
  ['the model of another session, left by an older version', { provider: 'openai', baseURL: ADDRESS.openai, model: 'grok-4-latest' }, { choices: {}, alone: 'grok-4-latest', connection: 'openai', isLeftover: true }],
  ['a model alone', { model: 'gpt-6-luna' }, { choices: {}, alone: 'gpt-6-luna' }],
  ['models next to the saved provider', { provider: 'grok', model: 'grok-4-latest', providerModels: { ollama: 'mine:8b', custom: 'kept-served' } }, { choices: { grok: 'grok-4-latest', ollama: 'mine:8b', custom: 'kept-served' }, connection: 'grok' }],
];
/** Approved projects, except the first one. */
const PROJECTS: Array<[string, object, State['project'] | 'not approved']> = [
  ['a folder nobody approved', { model: 'gpt-6.2-sol' }, 'not approved'],
  ['a project without a model', { maxRounds: 12 }, undefined],
  ['a project with a model of OpenAI', { model: 'gpt-6.2-sol', modelProvider: 'openai' }, { model: 'gpt-6.2-sol', provider: 'openai' }],
  ['a project that names a model alone', { model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-sol' }],
  ['a project that names a model without a family', { model: 'atelier-7' }, { model: 'atelier-7' }],
];

const goes = (model: string, provider: Provider) => GOES_TO[model]!.includes(provider);
function answersAt({ project, choices, alone }: State, provider: Provider): string {
  const own = choices[provider];
  if (project) {
    if (project.provider === provider) return project.model;
    if (!project.provider && goes(project.model, provider) && !(own && provider === 'custom' && HAS_HOME.includes(project.model))) return project.model;
  }
  return own ?? (alone && goes(alone, provider) ? alone : 'default');
}

/** The model of the project gives its place to a choice made for this provider. */
const isInTheWay = ({ project }: State, provider: Provider): boolean => project !== undefined && (project.provider ? project.provider === provider
  : goes(project.model, provider) && !(provider === 'custom' && HAS_HOME.includes(project.model)));
type Action = (state: State, provider: Provider, model: string, isApproved: boolean) => State;
const forUser = (state: State, provider: Provider, model: string): State => ({
  ...state, choices: { ...state.choices, [provider]: model }, ...(state.isLeftover && provider === state.connection ? { alone: undefined } : {}),
});
const inSession: Action = (state, provider, model, isApproved) => isApproved && (!state.project || isInTheWay(state, provider))
  ? { ...state, project: { model, provider } } : forUser(state, provider, model);
const byCommand: Action = (state, provider, model) => ({
  ...forUser(state, provider, model), ...(isInTheWay(state, provider) ? { project: { model, provider } } : {}),
});
/** A saved model replaces the one that nobody owned. */
const connect: Action = (state, provider, model) => ({ ...forUser(state, provider, model), connection: provider, alone: undefined });
/** Nothing says for whom: only what belongs to nobody moves. */
const forNobody: Action = (state, _provider, model, isApproved) => {
  if (state.connection || Object.keys(state.choices).length > 0) return state;
  const { project } = state;
  if (isApproved && (!project || (!project.provider && !HAS_HOME.includes(project.model)))) return { ...state, project: { model } };
  return { ...state, alone: model };
};
const forNobodyByCommand: Action = (state, _provider, model) => {
  const { project } = state;
  return { ...state, alone: model, ...(project && !project.provider && !HAS_HOME.includes(project.model) ? { project: { model } } : {}) };
};

let home: string;
const userFile = () => join(home, 'user-settings.json');
/** Not the home itself, whose settings need no approval. */
const projectFile = () => join(home, 'project/.codebuddy/settings.json');
const slash = (command: string) => async (provider: Provider, model: string) => {
  const client = { getCurrentProvider: () => provider, getBaseURL: () => ADDRESS[provider] } as unknown as CodeBuddyClient;
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  await dispatchSlashPrompt(`${command} ${model}`, { client });
};
const provide = (...args: string[]) => createProviderCommand().exitOverride().parseAsync(args, { from: 'user' });

/** A real name of each provider, then one that no list knows. */
const MODEL: Record<Provider, string> = { openai: 'gpt-7-nova', gemini: 'gemini-4-flash', grok: 'colossus-1', ollama: 'mine:4b', 'claude-cli': 'claude-opus-6', custom: 'custom-b' };
interface Command { name: string; at: Provider[]; terminal: 'its own' | 'none'; run: (provider: Provider, model: string) => Promise<unknown>; does: Action; model?: string }
const COMMANDS: Command[] = [
  { name: '/model', at: PROVIDERS, terminal: 'its own', run: slash('/model'), does: inSession },
  { name: '/new', at: ['openai', 'custom'], terminal: 'its own', run: slash('/new'), does: inSession },
  { name: 'provider model', at: PROVIDERS, terminal: 'its own', run: (_, model) => provide('model', model), does: byCommand },
  { name: 'provider use -m', at: ['openai', 'grok', 'ollama', 'claude-cli'], terminal: 'none', run: (provider, model) => provide('use', provider, '-m', model), does: (state, provider, model, isApproved) => ({ ...connect(state, provider, model, isApproved), project: byCommand(state, provider, model, isApproved).project }) },
  { name: 'onboard', at: ['gemini', 'ollama'], terminal: 'none', run: (provider, model) => persistProviderSelection(getProviderGuide(provider)!, model, 'test'), does: connect },
  { name: '--setup', at: ['openai', 'custom'], terminal: 'none', run: async (provider, model) => saveProvider({ baseURL: ADDRESS[provider], model }, 'test'), does: connect },
  { name: '/model without a client', at: ['openai'], terminal: 'none', model: 'tomorrow', run: async (_, model) => { resetEnhancedCommandHandler(); await dispatchSlashPrompt(`/model ${model}`); }, does: forNobody },
];

function terminal(provider: Provider | 'none'): void {
  for (const name of VARIABLES) vi.stubEnv(name, provider === 'none' ? undefined : TERMINAL[provider][name]);
}
function write({ user, project }: Files, isApproved: boolean): void {
  rmSync(userFile(), { force: true });
  if (user) writeFileSync(userFile(), JSON.stringify(user));
  writeFileSync(projectFile(), JSON.stringify(project));
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', isApproved ? 'true' : '');
  try { getCredentialManager().deleteCredential('apiKey'); } catch { /* none */ }
}
const model = (name: string | null | undefined, provider: Provider) => !name || name === 'default' ? findRuntimeProvider(provider)!.defaultModel : name;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'model-round-trip-'));
  mkdirSync(join(home, 'project/.codebuddy'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const entry of RUNTIME_PROVIDER_CATALOG) {
    for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
  }
  Reflect.deleteProperty(SettingsManager, 'instance');
  CredentialManager.resetInstance();
  getSettingsManager({ userSettingsPath: userFile(), projectSettingsPath: projectFile() });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ models: [{ name: 'gemma4:12b', size: 1024 }] })));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetEnhancedCommandHandler();
  CredentialManager.resetInstance();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

const situations = SETTINGS.flatMap(([label, user, says]) => PROJECTS.map(([where, project, state]) => ({
  label: `${label}, ${where}`, files: { user, project }, isApproved: state !== 'not approved',
  state: { ...says, ...(state && state !== 'not approved' ? { project: state } : {}) } as State,
})));

/** Every terminal, as the next launch reads it. */
function readings(label: string, state: State, wrong: string[]): void {
  for (const provider of PROVIDERS) {
    const got = savedSessionModel(provider).settingsModel;
    const want = answersAt(state, provider);
    if (model(got, provider) !== model(want, provider)) wrong.push(`${label} -> ${provider}: got ${String(got)}, want ${want}`);
  }
}

it('reads each file as what it says, in a session and in a one-shot command', () => {
  const wrong: string[] = [];
  for (const { label, files, isApproved, state } of situations) {
    write(files, isApproved);
    readings(label, state, wrong);
    for (const provider of PROVIDERS) {
      terminal(provider);
      vi.stubEnv('CODEBUDDY_PROVIDER', provider);
      const want = `${provider} ${model(answersAt(state, provider), provider)}`;
      const preview = previewSessionModel({ document: null });
      const command = resolveCommandProvider();
      if (`${preview.provider} ${model(preview.model, provider)}` !== want) wrong.push(`${label} preview ${provider}: got ${preview.provider} ${String(preview.model)}, want ${want}`);
      if (`${command?.providerLabel} ${command?.model}` !== want) wrong.push(`${label} command ${provider}: got ${command?.providerLabel} ${command?.model}, want ${want}`);
    }
  }
  expect(situations).toHaveLength(60);
  expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 40).join('\n')}`).toEqual([]);
}, TIMEOUT);

it.each(COMMANDS)('$name: the choice answers where it was made, every other provider answers as before', async ({ at, terminal: from, run, does, model: chosen }) => {
  const wrong: string[] = [];
  for (const { label, files, isApproved, state } of situations) for (const provider of at) {
    write(files, isApproved);
    terminal(from === 'none' ? 'none' : provider);
    await run(provider, chosen ?? MODEL[provider]);
    readings(`${label}, at ${provider}`, does(state, provider, chosen ?? MODEL[provider], isApproved), wrong);
  }
  expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 40).join('\n')}`).toEqual([]);
}, TIMEOUT);

/** The saved connections, and the xAI address that an older version wrote next to any provider. */
const CONNECTIONS: object[] = [
  ...SETTINGS.flatMap(([, user, { connection }]) => user && connection ? [user] : []),
  { provider: 'openai', baseURL: 'http://localhost:1234/v1', model: 'gpt-6-luna' },
  { provider: 'lm-studio', baseURL: 'http://192.0.2.5:1234/v1', model: 'served' },
  { provider: 'openai', baseURL: 'http://192.0.2.5/v1', model: 'claude-sonnet-5-5' },
  { provider: 'claude', model: 'claude-haiku-5-5' },
];
it.each(CONNECTIONS)('a model chosen in a session of the saved connection %j answers at its next launch', async user => {
  for (const isTyped of [false, true]) {
    write({ user, project: { maxRounds: 12 } }, true);
    terminal('none');
    const address = getSettingsManager().getSavedBaseURL()!;
    // The real client: it names some servers by their address, and calls the others custom.
    const client = new CodeBuddyClient('test', 'before', address, { enableFallbacks: false });
    getEnhancedCommandHandler().setCodeBuddyClient(client);
    expect(await dispatchSlashPrompt('/model tomorrow-2', { client })).not.toHaveProperty('failed');
    // As the launch does, with nothing typed or with the same address typed.
    const next = launchModel(isTyped ? connectionAt(address) : undefined, detectConfiguredProvider()?.provider);
    expect(next.settingsModel, isTyped ? 'typed' : 'saved').toBe('tomorrow-2');
  }
});

it('a model chosen in a session of a profile answers for the provider this profile names', async () => {
  vi.spyOn(getConfigManager(), 'getProfileConnection').mockReturnValue({ provider: 'openai', baseURL: 'http://192.0.2.5/v1' });
  write({ user: { provider: 'gemini', model: 'gemini-2.5-pro' }, project: { maxRounds: 12 } }, false);
  terminal('none');
  const client = new CodeBuddyClient('test', 'before', 'http://192.0.2.5/v1', { enableFallbacks: false });
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  await dispatchSlashPrompt('/model tomorrow-2', { client });
  expect(launchModel('openai', undefined).settingsModel).toBe('tomorrow-2');
  expect(launchModel('custom', undefined).settingsModel).toBe('gemini-2.5-pro');
});

it('provider model without any connection writes nothing under the name of a provider nobody chose', async () => {
  const wrong: string[] = [];
  for (const { label, files, isApproved, state } of situations.filter(({ state: { connection } }) => !connection || connection === 'grok').filter(({ files: { user } }) => !(user && 'provider' in user))) {
    for (const name of ['gpt-6.2-sol', 'qwen3:8b', 'tomorrow']) {
      write(files, isApproved);
      terminal('none');
      await provide('model', name);
      expect((JSON.parse(readFileSync(userFile(), 'utf8')) as object), label).not.toHaveProperty('providerModels');
      readings(`${label}, ${name}`, forNobodyByCommand(state, 'openai', name, isApproved), wrong);
    }
  }
  expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 40).join('\n')}`).toEqual([]);
}, TIMEOUT);

it('the menu offers the new names of its provider, and none of another one', () => {
  const offered = (provider: string, own: string[]) => menuModels('current', own, [{ model: 'gemini-2.5-pro' }, { model: 'my-tune' }], provider).map(({ model: name }) => name);
  expect(offered('chatgpt', ['gpt-6-sol', 'gpt-7-nova', 'nova-2'])).toEqual(['current', 'gpt-6-sol', 'gpt-7-nova', 'nova-2']);
  expect(offered('grok', ['colossus-1'])).toEqual(['current', 'colossus-1']);
  expect(offered('gemini', ['gemini-4-flash'])).toEqual(['current', 'gemini-4-flash', 'gemini-2.5-pro', 'my-tune']);
});

it('an address saved with its key inherits no model, and the previous provider keeps its own', () => {
  const wrong: string[] = [];
  for (const { label, files, isApproved, state } of situations) {
    write(files, isApproved);
    terminal('none');
    expect(saveKeyAndAddress('test', 'http://192.0.2.77/v1')).toBeUndefined();
    // A model saved for nobody is not for the new server either: it is removed, and said so.
    readings(label, { ...state, alone: undefined }, wrong);
  }
  expect(wrong, `${wrong.length} differences\n${wrong.slice(0, 40).join('\n')}`).toEqual([]);
}, TIMEOUT);
