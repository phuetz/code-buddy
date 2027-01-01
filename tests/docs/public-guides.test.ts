import { existsSync, globSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(file, 'utf8');
const start = read('docs/getting-started.md');

const guides = globSync(['docs/**/*.md', 'README*.md']);
const remote = read('docs/remote-access-tailscale.md');

// Keep a fact together with its subject without pinning wrapping, emphasis or word order.
function hasFacts(text: string, ...facts: RegExp[]) {
  const blocks = text.split(/\r?\n\s*\r?\n|\r?\n(?=- )/).map(block =>
    block.replace(/[`*]/g, '').replace(/\s+/g, ' '));
  expect(blocks.some(block => facts.every(fact => fact.test(block))), facts.join(', ')).toBe(true);
}

it('links a Tailscale-only listener and a protected remote test', () => {
  expect(start).toContain('](remote-access-tailscale.md)');
  hasFacts(remote, /buddy server/, /--host 192\.0\.2\.10/, /--port 3000/);
  expect(remote).toContain('JWT_SECRET');
  expect(remote).toContain('/api/sessions');
  expect(remote).toContain('401');
  expect(remote).toContain('Authorization: Bearer');
  expect(remote).not.toMatch(/--host 0\.0\.0\.0|--host tailscale0|cb_sk_/);
});

it('distinguishes the default approval and fleet scopes', () => {
  hasFacts(remote, /\bchat\b/, /chat:stream/, /sessions/, /tools/);
  hasFacts(remote, /buddy token\b/, /approvals/, /confirmation/i);
  hasFacts(remote, /buddy fleet token/, /fleet:listen/, /peer:invoke/, /(?:without|no|omit\w*|not grant) approvals/i);
  hasFacts(remote, /--scopes/, /replac|overrid/i, /default/i);
  hasFacts(remote, /agent/i, /tools/i, /quota/i, /30 days|30d/);
});

it('retires the working plan and marks the launch material as historical', () => {
  expect(existsSync('docs/launch/TAILSCALE-REMOTE-PLAN.md')).toBe(false);
  expect(read('docs/launch/LAUNCH-1.6.0.md')).toMatch(/historical/i);
});

it('uses example peers and a reachable authenticated address in the lab', () => {
  const fleet = read('docs/fleet-guide.md');
  expect(fleet).toContain('--name peer-a');
  hasFacts(fleet, /buddy server/, /--host 203\.0\.113\.10/, /--port 3000/);
  expect(fleet).not.toContain('propositions/');
  expect(read('docs/channel-a2a-bridge.md')).toContain('buddy server');
  expect(read('docs/channel-a2a-bridge.md')).not.toContain('systemctl restart');
});

it('keeps private test drivers out of public instructions', () => {
  for (const file of [
    'FINALISATION-CODE-BUDDY-2026-09-14', 'RESOURCE-CATALOG-2026-09-14',
    'MEMORY-TURN-SCOPE-2026-09-14', 'first-hour-data-preservation',
    'demos/cowork-computer-use', 'lisa-stablegen-worker', 'robot-gpu-admission',
  ]) {
    expect(read('docs/' + file + '.md'), file).not.toMatch(/scripts\/qa\/|tests\/qa\/|<QA_ARTIFACTS>/);
  }
});

const readme = read('README.md');
const french = read('README.fr.md');
const install = read('docs/install.md');

it('distinguishes address setup from choosing a provider', () => {
  hasFacts(start, /buddy --setup/, /base URL/i, /API key/i, /model/i, /theme/i);
  hasFacts(start, /buddy --setup/, /provider use/, /CLI/, /Enter/, /theme/i);
});

it('separates the installation minimum from the two CI series warnings', () => {
  for (const page of [readme, french, install]) {
    expect(page).toContain('22.23.4');
    hasFacts(page, /buddy doctor/, /22\.24\.0/, /24\.24\.0/, /warn|avert/i);
    expect(page).not.toContain('24.22.1');
  }
});

it('keeps doctor repair precautions next to each recommendation', () => {
  const section = install.split('### Before automatic repairs')[1]?.split(/^##/m)[0] ?? '';
  for (const fact of ['Ollama', 'download', '.lock', '.pid', 'hour', 'without confirmation',
    '.codebuddy/', '.codebuddy/daemon/', '.codebuddy/sessions/']) {
    expect(section.replace(/\s+/g, ' ')).toContain(fact);
  }
  for (const file of guides) {
    for (const block of read(file).split(/\r?\n\s*\r?\n/)) {
      if (!/buddy doctor\s+\[?--fix/.test(block)) continue;
      if (file.endsWith('install.md') && section.includes(block)) continue;
      expect(block, file).toContain('#before-automatic-repairs');
      expect(block, file).toMatch(/stop|arrêter/i);
    }
  }
});

it('includes strategies and separates automatic application from a Git commit', () => {
  for (const page of [start, readme]) {
    hasFacts(page, /cycle/, /strategies/, /loop/, /propose-only/);
    hasFacts(page, /auto-apply/, /learning store/i, /(?:not|never|no) commit/i);
  }
});

it('explains why a headless edit can be refused despite a successful exit', () => {
  hasFacts(start, /--auto-approve/, /edit/i, /approval/i, /refus|deni/i, /exit\D*0\b/i);
});

it('links the corrected changelog from both sections of the previous release', () => {
  const notes = read('docs/RELEASE-NOTES-2.4.0.md');
  expect(notes.match(/\]\(\.\.\/CHANGELOG\.md\)/g)).toHaveLength(2);
  expect(notes).not.toContain('blob/v2.4.0/CHANGELOG.md');
});

it('starts installation with a command and keeps the build workaround in the guide', () => {
  expect(readme).toMatch(/## Install\s+```(?:bash|sh)\s+npm (?:i|install) -g @phuetz\/code-buddy/);
  expect(readme).not.toContain('--workspace=@phuetz/companion-core');
  expect(install).toContain('--workspace=@phuetz/companion-core run build');
  expect(install).toContain('--ignore-scripts');
});

it('keeps the installation gate visible and links the Cowork license details', () => {
  hasFacts(readme, /skill/i, /install/i, /gain|improv/i, /regress/i);
  expect(readme).toContain('cowork.md#skill-licenses');
  expect(readme).not.toContain('`skill-creator`');
  const licenses = read('docs/cowork.md').split(/^## Skill licenses/im)[1]?.split(/^## /m)[0] ?? '';
  hasFacts(licenses, /xlsx/, /MIT/);
  hasFacts(licenses, /skill-creator/, /Apache 2\.0/);
});

it('gives both audiences the same opt-in warning and preserves the strict archive recipe', () => {
  for (const page of [readme, french]) {
    hasFacts(page, /CODEBUDDY_SELF_IMPROVE=auto-apply/, /(?:without|sans) --apply/i);
    expect(page).toContain('buddy improve skills-consolidate');
    expect(page).toContain('buddy improve skills-list');
  }
  expect(french).toContain('@phuetz/code-buddy@latest');
  hasFacts(french, /npm view/, /buddy --version/);
  hasFacts(french, /Linux/, /Windows/, /macOS/, /CI/);
  expect(french).toContain('docs/install-archive-npm.fr.md');
  expect(french).not.toContain('--allow-scripts');
  expect(read('docs/install-archive-npm.fr.md')).toContain('--strict-allow-scripts --allow-scripts=');
});

it('links the local Cowork walkthrough without a zero-cost promise', () => {
  const section = start.split('## Onboarding the Cowork GUI')[1]!.split('## Headless Mode')[0]!;
  expect(section).not.toContain('$0');
  expect(readme).toContain('getting-started.md#onboarding-the-cowork-gui-ollama)');
});

it('separates the test user from the host owner before the listener starts', () => {
  const beforeStart = remote.split('buddy server ')[0]!.replace(/\\\r?\n\s*/g, ' ');
  const owner = beforeStart.match(/export CODEBUDDY_OWNER_USER_ID=(\S+)/)?.[1];
  const token = beforeStart.match(/^buddy token .*$/m)?.[0] ?? '';
  const user = token.match(/--user (\S+)/)?.[1];
  expect(token).toContain('--scopes sessions');
  expect(owner).toBeTruthy();
  expect(user).toBeTruthy();
  expect(user).not.toBe(owner);
  for (const route of ['/api/runs', '/api/identity', '/api/cron/jobs']) {
    expect(beforeStart).toContain(route);
  }
  hasFacts(beforeStart, /CODEBUDDY_OWNER_USER_ID/, /every|all/i, /JWT/i, /owner/i);
  expect(beforeStart).toContain('403');
  expect(remote).not.toMatch(/\bread\s+[^\n]*-p\b/);
});

// Only commands with a stable, documented option set. No shell execution.
const fleetOptions: Record<string, string> = {
  listen: '--jwt --api-key --name --auto-reconnect --max-attempts',
  history: '--peer --type --json',
  stop: '--all',
  status: '--with-sessions',
  describe: '--timeout --json',
  send: '--timeout',
  tool: '--timeout --stream',
  chat: '--system --system-prompt --dispatch-profile --model --provider --profile --name --session --all',
  route: '--privacy --dispatch-profile --max-cost --max-latency --tokens --profile --max-cost-usd --max-latency-ms --parallelism --estimated-tokens --timeout --delegate --delegate-timeout --council --json',
};

function declaredOptions(file: string, marker: string) {
  const command = read(file).split(marker)[1]?.split('.action(')[0] ?? '';
  expect(command, file).not.toBe('');
  return ['--help', ...[...command.matchAll(/\.(?:requiredO|o)ption\(['"][^'"]*?(--[\w-]+)/g)].map(match => match[1]!)];
}

it('checks long options and WebSocket paths in fleet and server examples', () => {
  const token = declaredOptions('src/commands/token.ts', 'function attachTokenOptions(');
  const cli: Record<string, string[]> = {
    server: declaredOptions('src/index.ts', '.command("server")'),
    doctor: declaredOptions('src/commands/cli/utility-commands.ts', ".command('doctor')"),
    token,
    'fleet token': token,
  };
  const command = /(?:^|[\s`>])(?:\/fleet (\w+)|buddy (fleet token|token|server|doctor))\b([^`\n#|;&]*)/gm;
  for (const file of guides) {
    const text = read(file).replace(/\\\r?\n\s*/g, ' ');
    for (const [, action, name, args] of text.matchAll(command)) {
      const allowed = action ? fleetOptions[action]?.split(' ') : cli[name!];
      if (!allowed) continue;
      for (const flag of args!.match(/--[a-z][\w-]*/g) ?? []) {
        expect(allowed, file + ' ' + (action ?? name)).toContain(flag);
      }
      if (action === 'listen' && /^\s+wss?:/.test(args!)) {
        expect(args!.trim().split(/\s+/)[0], file).toMatch(/\/ws$/);
      }
    }
  }
});

it('gives a peer only the Fleet scopes in every copyable token command', () => {
  let found = 0;
  for (const file of guides) {
    for (const [, block] of read(file).matchAll(/^[ \t]*```\w*\r?\n([\s\S]*?)^[ \t]*```/gm)) {
      for (const [command] of block!.replace(/\\\r?\n\s*/g, ' ').matchAll(/buddy fleet token\b[^\n|#]*/g)) {
        if (/--role admin|--help/.test(command)) continue;
        found++;
        expect(command, file).toMatch(/--user[ =]\S+/);
        expect(command, file).toMatch(/--scopes[ =]\S+/);
      }
    }
    // Inline advice counts too: a list with a Fleet scope is meant for a peer.
    for (const [, list] of read(file).matchAll(/--scopes[ =]["']?([\w:,]+)/g)) {
      const scopes = list!.split(',');
      if (scopes.includes('admin') || !scopes.some(scope => /^(?:fleet|peer):/.test(scope))) continue;
      expect(scopes.filter(scope => !['fleet:listen', 'peer:invoke'].includes(scope)), file).toEqual([]);
    }
  }
  expect(found).toBeGreaterThan(4);
});

it('names the host owner before a guide starts a server for another machine', () => {
  let found = 0;
  for (const file of guides) {
    for (const [, raw] of read(file).matchAll(/^[ \t]*```\w*\r?\n([\s\S]*?)^[ \t]*```/gm)) {
      const block = raw!.replace(/\\\r?\n\s*/g, ' ');
      const start = block.search(/^(?![ \t]*#).*\bserver\b(?=[^\n]*--host[ =](?!127\.0\.0\.1|localhost|\[?::1))/m);
      if (start < 0) continue;
      found++;
      const line = block.slice(start).split('\n')[0]!;
      expect((block.slice(0, start) + line).replace(/^[ \t]*#.*$/gm, ''), file).toMatch(/CODEBUDDY_OWNER_USER_ID\s*=\s*["']?[\w.@-]+/);
    }
  }
  expect(found).toBeGreaterThan(3);
});

it('mints the personal tokens for the owner that the same guide declares', () => {
  for (const file of ['docs/getting-started.md', 'docs/security.md']) {
    const commands = [...read(file).matchAll(/^(?![ \t]*#).*?\bbuddy token\b([^\n|#]*)$/gm),
      ...read(file).matchAll(/\$\([^\n)]*\bbuddy token\b([^\n|)]*)/g)].map(match => match[1]!).filter(args => /^ --/.test(args));
    expect(commands.length, file).toBeGreaterThan(2);
    for (const command of commands) expect(command, file).toContain('--user operator');
  }
  expect(start).toContain('export CODEBUDDY_OWNER_USER_ID=operator');
});

it('names the host owner in the container recipe, its sample settings and their guides', () => {
  expect(read('.env.example')).toMatch(/^# CODEBUDDY_OWNER_USER_ID=operator$/m);
  expect(read('docker-compose.yml').split('\nservices:')[0]).toContain('CODEBUDDY_OWNER_USER_ID');
  const deployment = read('deploy/kubernetes/deployment.yaml');
  expect(deployment).toMatch(/args: \["server",[\s\S]*name: CODEBUDDY_OWNER_USER_ID\n/);
  const settings = read('deploy/kubernetes/configmap.yaml');
  expect(settings).toMatch(/^ {2}CODEBUDDY_OWNER_USER_ID: "operator"$/m);
  for (const [, key] of deployment.matchAll(/configMapKeyRef:\s+name: \S+\s+key: (\w+)/g)) {
    expect(settings, key).toMatch(new RegExp('^ {2}' + key + ':', 'm'));
  }
  for (const file of ['docs/install.md', 'docs/deployment.md']) {
    const text = read(file);
    for (const match of text.matchAll(/cp \.env\.example \.env/g)) {
      expect(text.slice(match.index, match.index + 260), file).toContain('CODEBUDDY_OWNER_USER_ID');
    }
  }
});

it('tells the owner that the chat scope still spends the model quota of the server', () => {
  const choice = remote.split('## Choose a token for normal use')[1]!.split(/^## /m)[0]!;
  const paragraph = choice.split(/\r?\n\s*\r?\n/).find(text => text.includes('CODEBUDDY_OWNER_USER_ID')) ?? '';
  hasFacts(paragraph, /\bchat\b/, /companion/i, /quota/i, /--scopes/);
});

it('labels the French overview in the main navigation', () => {
  const title = readme.match(/\[([^\]]*Français[^\]]*)\]\(README\.fr\.md\)/i)?.[1];
  expect(title).toMatch(/aperçu|présentation|sélection|mémoire|apprentissage/i);
});
