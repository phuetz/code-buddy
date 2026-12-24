/**
 * Preload (`node --import`) for a CLI started by a test: writes the address of
 * every request that would leave this machine to `ESSAI_SORTIES`, and blocks it.
 */
export const NETWORK_RECORDER = `
import fs from 'node:fs'; import http from 'node:http'; import https from 'node:https'; import { syncBuiltinESMExports } from 'node:module';
const log = (url) => { const host = new URL(url).hostname; if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return; fs.appendFileSync(process.env.ESSAI_SORTIES, url + '\\n'); throw new Error('sortie bloquée'); };
const real = globalThis.fetch; globalThis.fetch = async (input, init) => { log(String(input?.url ?? input)); return real(input, init); };
for (const [module, scheme] of [[http, 'http:'], [https, 'https:']]) for (const name of ['request', 'get']) {
  const before = module[name]; module[name] = (first, ...rest) => {
    log(typeof first === 'string' || first instanceof URL ? String(first) : (first.protocol ?? scheme) + '//' + (first.hostname ?? first.host ?? 'localhost'));
    return before(first, ...rest); };
}
syncBuiltinESMExports();
`;
