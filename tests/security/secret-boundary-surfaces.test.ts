import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeSendMessage } from '../../src/channels/send-message.js';
import { ChannelManager, MockChannel, type OutboundMessage } from '../../src/channels/core.js';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { RunStore } from '../../src/observability/run-store.js';
import { CronScheduler, type CronJob } from '../../src/scheduler/cron-scheduler.js';
import { secretBoundary, boundaryDiagnostic } from '../../src/security/secret-boundary.js';
import { getSSRFGuard, resetSSRFGuard } from '../../src/security/ssrf-guard.js';
import * as scrubber from '../../src/security/secret-scrubber.js';
import { registerSecretSource, resolveSecretRef } from '../../src/config/secret-ref.js';
import { CredentialManager } from '../../src/security/credential-manager.js';
import { isChannelStreamEditsEnabled } from '../../src/channels/stream-edits.js';

const fixture = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
const password = 'qa-plain-boundary-opaque-73!';
const itLinux = it.skipIf(process.platform !== 'linux');
const agent = vi.hoisted(() => ({ fail: false, output: '', prompts: [] as string[], releases: 0 }));
vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    async processUserMessage(prompt: string) {
      agent.prompts.push(prompt);
      if (agent.fail) throw new Error(agent.output);
      return [{ type: 'assistant', content: agent.output }];
    }
    abortCurrentOperation(): void { /* mock */ }
    releaseInstanceResources() { agent.releases++; }
  },
}));
import '../../src/daemon/register-cron-agent.js';
vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({
  executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })),
}));

let root: string;
let store: RunStore | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-surfaces-'));
  resetSSRFGuard();
  getSSRFGuard({ allowedHosts: ['127.0.0.1'], resolveDns: false });
  vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
  vi.stubEnv('QA_PASSWORD', password);
  agent.fail = false;
  agent.output = `sub-agent final: ${fixture} ${password}`;
  agent.prompts = [];
  agent.releases = 0;
});
afterEach(async () => {
  resetSSRFGuard();
  vi.restoreAllMocks();
  store?.dispose();
  await store?.whenStreamsClosed();
  store = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});
function safe(value: unknown) {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(fixture);
  expect(serialized).not.toContain(password);
}
function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const f = path.join(dir, entry.name);
    return entry.isDirectory() ? files(f) : [f];
  });
}
function job(): CronJob {
  return { id: 'qa-job', name: `Audit ${password}`, type: 'every', schedule: { every: 60000 },
    task: { type: 'message', message: 'Return the delegated final response' }, status: 'active',
    createdAt: new Date(0), runCount: 0, errorCount: 0, enabled: true,
    delivery: { webhookUrl: 'http://127.0.0.1:1/fixture-only' } };
}
function bridge() {
  store = new RunStore(path.join(root, 'runs'));
  return new CronAgentBridge({ apiKey: 'fixture-credential', maxToolRounds: 2, jobTimeoutMs: 1000,
    releaseAgentResources: true, runStore: store });
}

describe('secret boundary output surfaces', () => {
  itLinux('filters transport, preview, outbox, result and diagnostic metadata', async () => {
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'cli' });
    const captured: OutboundMessage[] = [];
    channel.send = vi.fn(async message => {
      captured.push(message);
      return { success: false, error: `${fixture} ${password}`, messageId: password, timestamp: new Date(0) };
    });
    manager.registerChannel(channel);
    const input = { channel: 'cli' as const, channelId: 'qa', content: `${fixture} ${password}`,
      approvedBy: `operator ${password}`, dryRun: false };
    const result = await executeSendMessage(input, { rootDir: root, channelManager: manager });
    expect(result.status).toBe('failed');
    safe(captured); safe(result);
    for (const f of files(root)) safe(fs.readFileSync(f, 'utf8'));
    const preview = await executeSendMessage({ ...input, dryRun: true }, { rootDir: root });
    safe(preview);
    expect(captured).toHaveLength(1);
  });
  itLinux('filters before an injected channel manager, independently from the registered-channel guard', async () => {
    const captured: unknown[] = [];
    const channelManager = { send: async (_type: unknown, message: unknown) => {
      captured.push(message); return { success: true, timestamp: new Date(0) };
    } } as unknown as ChannelManager;
    await executeSendMessage({ channel: 'cli', channelId: 'qa', content: `${fixture} ${password}`, dryRun: false, approvedBy: 'operator' }, { rootDir: root, channelManager });
    expect(captured).toHaveLength(1); safe(captured);
  });
  itLinux('keeps approval and policy denial, and never sends to a rewritten destination', async () => {
    const manager = new ChannelManager();
    const channel = new MockChannel();
    const send = vi.spyOn(channel, 'send');
    manager.registerChannel(channel);
    const input = { channel: 'cli' as const, channelId: 'qa', content: fixture, dryRun: false };
    const missing = await executeSendMessage(input, { rootDir: root, channelManager: manager });
    expect(missing.status).toBe('blocked');
    const denied = await executeSendMessage({ ...input, approvedBy: 'operator' }, { rootDir: root,
      channelManager: manager, sendPolicy: { evaluate: () => ({ allowed: false, reason: password }) } as never });
    expect(denied.status).toBe('blocked'); safe(denied);
    await expect(executeSendMessage({ ...input, channelId: password, approvedBy: 'operator' },
      { rootDir: root, channelManager: manager })).rejects.toThrow('routing');
    expect(send).not.toHaveBeenCalled();
  });
  itLinux('censors thrown channel diagnostics and direct registered sends, including broadcast', async () => {
    const manager = new ChannelManager();
    const channel = new MockChannel();
    const captured: unknown[] = [];
    channel.send = async message => { captured.push(message); throw new Error(`${fixture} ${password}`); };
    manager.registerChannel(channel);
    await expect(channel.send({ channelId: 'qa', content: password, channelData: { [password]: fixture } }))
      .rejects.toThrow('[REDACTED');
    safe(captured);
    const result = await executeSendMessage({ channel: 'cli', channelId: 'qa', content: fixture,
      approvedBy: 'operator', dryRun: false }, { rootDir: root, channelManager: manager });
    safe(result);
    expect(result.ok).toBe(false);
  });
  itLinux('captures reemitted sub-agent output in webhook, artifacts, history, prompts and events', async () => {
    const transport: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => { transport.push([url, init]); return { ok: true }; }));
    const b = bridge();
    const events: unknown[] = [];
    b.on('job:complete', r => events.push(r));
    const result = await b.executeJob(job());
    safe(result); safe(events); safe(transport); safe(agent.prompts);
    expect(transport).toHaveLength(1);
    expect(agent.releases).toBe(1);
    const run = store!.listRuns()[0]!;
    await store!.whenStreamsClosed();
    for (const f of files(root)) {
      safe(fs.readFileSync(f, 'utf8'));
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    for (const dir of [path.join(root, 'runs'), path.join(root, 'runs', run.runId), path.join(root, 'runs', run.runId, 'artifacts')]) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });
  itLinux('censors an agent that starts then fails, releases once, and clears active state', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const b = bridge();
    agent.fail = true;
    const events: unknown[] = [];
    b.on('job:error', r => events.push(r));
    await expect(b.executeJob(job())).rejects.toThrow('[REDACTED');
    expect(agent.prompts).toHaveLength(1);
    expect(agent.releases).toBe(1);
    expect(b.getActiveJobCount()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    safe(events);
    await store!.whenStreamsClosed();
    for (const f of files(root)) safe(fs.readFileSync(f, 'utf8'));
  });
  itLinux('refuses a sensitive webhook URL before hooks or transport', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const b = bridge();
    const j = job(); j.delivery!.webhookUrl += `?password=${password}`;
    await expect(b.deliverResult(j, fixture)).rejects.toThrow('routing');
    expect(fetch).not.toHaveBeenCalled();
  });
  itLinux('blocks boundary malfunction before sends, persistence or fan-out; diagnostic stays static', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const b = bridge();
    const manager = new ChannelManager(); const channel = new MockChannel();
    const send = vi.spyOn(channel, 'send'); manager.registerChannel(channel);
    vi.spyOn(scrubber, 'scrubBoundaryValue').mockImplementation(() => { throw new Error(password); });
    await expect(channel.send({ channelId: 'qa', content: fixture })).rejects.toThrow('Secret boundary blocked output');
    await expect(b.deliverResult(job(), fixture)).rejects.toThrow('Secret boundary blocked output');
    await expect(executeSendMessage({ channel: 'cli', channelId: 'qa', content: fixture }, { rootDir: root })).rejects.toThrow('Secret boundary blocked output');
    expect(send).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, '.codebuddy'))).toBe(false);
    expect(boundaryDiagnostic(new Error(password))).toBe('Secret boundary blocked output');
  });
  it('filters arbitrary SecretSource and CredentialManager values already resolved', async () => {
    const sourceValue = 'plainResolvedValueWithoutPrefix73!';
    registerSecretSource({ id: 'qa-boundary', resolve: async () => sourceValue });
    expect(await resolveSecretRef('${qa-boundary:item}')).toBe(sourceValue);
    expect(secretBoundary(`echo ${sourceValue}`)).toBe('echo [REDACTED:runtime]');
    CredentialManager.resetInstance();
    const credentials = CredentialManager.getInstance({ credentialsPath: path.join(root, 'credentials', 'credentials.json'), encryptionEnabled: false, warnPlainText: false });
    credentials.setCredential('apiKey', 'plainStoredValueWithoutPrefix42!');
    const value = credentials.getCredential('apiKey')!;
    expect(secretBoundary(`echo ${value}`)).not.toContain(value);
    CredentialManager.resetInstance();
  });
  it('scrubs logger and telemetry values, including errors, without a silent depth escape', () => {
    safe(scrubber.scrubSecrets(`diagnostic ${password} ${fixture}`));
    safe(scrubber.scrubValue({ exception: { message: `${password} ${fixture}`, arguments: [password], url: `https://qa.invalid/?key=${fixture}` } }));
    expect(scrubber.scrubValue({ get value() { throw new Error(password); } })).toBe('[Secret boundary blocked output]');
  });
  it('rejects cyclic, deep, accessor or unsupported envelopes instead of returning originals', () => {
    const cyclic: Record<string, unknown> = { value: password }; cyclic.self = cyclic;
    expect(() => secretBoundary(cyclic)).toThrow('Secret boundary blocked');
    expect(() => secretBoundary({ get value() { throw new Error(password); } })).toThrow('Secret boundary blocked');
    expect(() => secretBoundary(new Map([['key', password]]))).toThrow('Secret boundary blocked');
    let deep: unknown = password; for (let n = 0; n < 66; n++) deep = { next: deep };
    expect(() => secretBoundary(deep)).toThrow('Secret boundary blocked');
    const original = { value: `${password} ${fixture}`, date: new Date(0) };
    const sanitized = secretBoundary(original);
    safe(sanitized); expect(secretBoundary(sanitized)).toEqual(sanitized);
    expect(original.value).toContain(password);
  });
  it('preserves ordinary bytes and does not treat the feature flag as a credential', () => {
    const ordinary = 'ordinary output true false 73';
    expect(secretBoundary(ordinary)).toBe(ordinary);
    vi.stubEnv('QA_PASSWORD', 'runtime');
    expect(secretBoundary('runtime')).toBe('runtime');
    vi.stubEnv('QA_PASSWORD', 'REDACTED');
    expect(() => secretBoundary('REDACTED')).toThrow('Secret boundary blocked output');
  });
  it('disables partial text previews under the boundary', () => {
    expect(isChannelStreamEditsEnabled({ CODEBUDDY_SECRET_BOUNDARY: 'true', CODEBUDDY_CHANNEL_STREAM_EDITS: 'true' })).toBe(false);
  });
  itLinux('filters scheduler result/error history before persistence and chained prompts', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(root, 'cron', 'jobs.json'), historyPath: path.join(root, 'cron', 'history') });
    const events: unknown[] = [];
    scheduler.on('job:run:complete', r => events.push(r));
    scheduler.on('job:run:error', (r, error) => events.push([r, error.message]));
    scheduler.on('error', error => { throw error; });
    const inputs: unknown[] = [];
    scheduler.setTaskExecutor(async (_job, inputData) => { inputs.push(inputData); return { output: agent.output }; });
    const j = await scheduler.addJob({ name: 'qa', type: 'every', schedule: { every: 60000 }, task: { type: 'message', message: 'qa' } });
    const next = await scheduler.addJob({ name: 'next', type: 'every', schedule: { every: 60000 }, task: { type: 'message', message: 'next' } });
    await scheduler.updateJob(j.id, { then: next.id });
    safe(await scheduler.runJobNow(j.id));
    expect(inputs).toHaveLength(2); safe(inputs);
    expect(inputs[1]).toContain('[REDACTED');
    scheduler.setTaskExecutor(async () => { throw new Error(agent.output); });
    safe(await scheduler.runJobNow(j.id)); safe(events);
    for (const f of files(root)) safe(fs.readFileSync(f, 'utf8'));
    await scheduler.stop();
  });
});
