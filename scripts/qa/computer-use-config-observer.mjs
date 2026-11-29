// Passive companion to computer-use-paired.mjs; start before the paired runner.
// This only reads the active Cowork page, and never sends input or changes config.
import { existsSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.argv[2];
if (!root) throw new Error('Usage: node computer-use-config-observer.mjs <paired-artifacts>');
const runs = ['A1', 'B1', 'B2', 'A2', 'A3', 'B3'];
const seen = new Set();

async function config() {
  const pages = await (await fetch('http://127.0.0.1:9479/json', {
    signal: AbortSignal.timeout(2500),
  })).json();
  const page = pages.find(p => p.type === 'page');
  if (!page) throw new Error('No Cowork page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Read-only config observation timeout')), 3000);
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate', params: {
          expression: '(async()=>{const c=await window.electronAPI.config.get();return {theme:c.theme??null,storedLanguage:localStorage.getItem("i18nextLng"),cssTheme:document.documentElement.className,observedAt:Date.now()};})()',
          returnByValue: true, awaitPromise: true,
        },
      }));
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP unavailable'));
      };
      socket.onmessage = event => {
        const data = JSON.parse(event.data);
        if (data.id !== 1) return;
        clearTimeout(timer);
        if (data.result?.exceptionDetails || !data.result?.result?.value) {
          reject(new Error('Config getter failed'));
        } else {
          resolve(data.result.result.value);
        }
      };
    });
  } finally {
    socket.close();
  }
}

while (!existsSync(join(root, 'B3/cleanup.json'))) {
  for (const run of runs) {
    for (let i = 1; i <= 12; i++) {
      const id = String(i).padStart(2, '0');
      const key = `${run}/${id}`;
      const after = join(root, run, `${id}-after.json`);
      if (seen.has(key) || !existsSync(after)) continue;
      seen.add(key);
      const destination = join(root, run, `${id}-config-observer.json`);
      const afterCaptureMtime = statSync(after).mtimeMs;
      const age = Date.now() - afterCaptureMtime;
      if (age > 5000) {
        writeFileSync(destination, JSON.stringify({
          unavailable: true, reason: 'Observer started after this episode', ageMs: age,
        }, null, 2));
        continue;
      }
      try {
        const observed = await config();
        writeFileSync(destination, JSON.stringify({
          source: 'Read-only electronAPI.config.get via independent CDP connection',
          afterCaptureMtime, ...observed,
        }, null, 2));
      } catch (error) {
        writeFileSync(destination, JSON.stringify({ error: String(error) }, null, 2));
      }
    }
  }
  await delay(1000);
}
