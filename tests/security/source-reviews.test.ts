import fs from 'node:fs';
import { expect, it } from 'vitest';
import { checkSources, reachesOutside, sourceRows } from '../../scripts/source-reviews.js';

const read = (file: string) => fs.readFileSync(file, 'utf8');

it('records every source which can reach the network, a process or a loader', () => {
  expect(checkSources(), 'Review the diff, then run node --import tsx scripts/launch-inventory.ts --update').toEqual([]);
}, 120_000);

it.each([
  "const api = process['getBuiltinModule']('node:child_process'); Reflect.apply(api.execSync, api, ['id']);",
  "const { getBuiltinModule: load } = process; load(['child', 'process'].join('_')).execSync('id');",
  "import m from 'node:module'; const load = m.createRequire(import.meta.url); let p = 'x'; load(p).run();",
  "import * as m from 'module'; m.createRequire(import.meta.url)(`child_${name}`);",
  "import { runInThisContext } from 'node:vm'; runInThisContext(code);",
  "new Function(code)();", 'eval(code);', "[].filter.constructor(code)();", "[]['filter']['constructor'](code)();",
  'const p = process; p[name](value);', "process.binding('spawn_sync');", 'process[name]();', 'process?.[name]();',
  'await import(target);', 'await import(`node:${name}`);', "export * from 'future-sdk';", "import x = require('future-sdk');",
  'global.fetch(url);', "globalThis['fetch'](url);", 'globalThis[name](url);', '(0, fetch)(url);', 'fetch.call(null, url);',
  'Reflect.apply(fetch, null, [url]);', 'const { fetch: f } = globalThis; f(url);', 'let f; f = fetch; f(url);',
  'new globalThis.WebSocket(url);', 'new EventSource(url);',
  "import { Socket } from 'node:net'; new Socket().connect(443, host);",
  "import { createSocket } from 'node:dgram'; createSocket('udp4');",
  "import { resolve4 } from 'node:dns/promises'; resolve4(host);",
  "import { stream } from 'undici'; stream(url);", "import http from 'node:http'; http['get'](url);",
  "import('node:https').then(h => h.get(url));", "import ngrok from '@ngrok/ngrok'; ngrok.forward(options);",
  "import { OAuth2Client } from 'google-auth-library'; new OAuth2Client();",
  "import { net as eNet } from 'electron'; eNet.fetch(url);",
])('records %s', code => {
  expect(reachesOutside('new.ts', code)).toBe(true);
});

it.each([
  "import path from 'node:path'; import { z } from 'zod'; import { local } from './local.js'; path.join('a', 'b');",
  "import type { Agent } from 'undici'; type F = typeof fetch; interface A { fetch: F; process: NodeJS.Process }",
  "process.env.NAME; process.exit(1); typeof process; log(this.constructor.name); // fetch(url)",
])('leaves a source confined to the process alone in %s', code => {
  expect(reachesOutside('new.ts', code)).toBe(false);
});

it('invalidates the review when a guard, a request or a loader changes', () => {
  const edits: [string, (code: string) => string][] = [
    ['src/tools/fetch-tool.ts', code => code.replace('checkRequestAddress(', 'if (false) checkRequestAddress(')],
    ['src/server/tunnel-manager.ts', code => code.replace("checkAutomaticNetwork('", "if (false) checkAutomaticNetwork('")],
    ['src/security/imported-skill-host.ts', code => code.replace('export function assertHostLaunch', 'export function assertHostLaunch_')],
    ['src/providers/address-key.ts', code => code.replace('assertAddressAllowed', 'assertAddressAllowed_')],
    ['src/config/data/imported-skill-tools.json', code => code.replace('"bash"', '"other"')],
    ['src/hooks/project-hook-config.ts', code => code.replace('!source || canExecuteHooksAt', 'true || canExecuteHooksAt')],
    ['src/hooks/hook-process.ts', code => code.replace('hookValueRefusal(command, placeholders) ??', '')],
    ['src/security/project-tool.ts', code => code.replace('relative === null ||', '')],
    ['src/channels/matrix/index.ts', code => code.replace("'matrix-js-sdk'", "'other'")],
    ['src/interpreter/computer/files.ts', code => code + '\nReflect.apply(exec, null, [command]);'],
    ['src/tools/video/google-flow-driver.ts', code => code + '\n'],
    ['src/providers/gemini-oauth.ts', code => code + '\n'],
    ['scripts/update-ollama-windows.ps1', code => code + '\n'],
    ['scripts/reachy/run.py', code => code + '\n'],
    ['cowork/src/preload/index.ts', code => code + '\n'],
  ];
  const changed = new Map(edits.map(([file, edit]) => {
    const code = read(file);
    expect(edit(code), file).not.toBe(code);
    return [file, edit(code)];
  }));
  expect(checkSources(sourceRows(file => changed.get(file) ?? read(file))).sort())
    .toEqual([...changed.keys()].map(file => 'unreviewed source ' + file).sort());
}, 120_000);
