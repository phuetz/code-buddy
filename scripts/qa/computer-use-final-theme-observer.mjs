// Passive sampling added for A2/A3/B3: Cowork can exit before a post-case read.
// Earlier suites deliberately remain unsampled; do not invent missing readings.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.argv[2];
if (!root) throw new Error('Usage: node computer-use-final-theme-observer.mjs <paired-artifacts>');
const runs = ['A2', 'A3', 'B3'];
const exists = async p => fs.access(p).then(() => true, () => false);

async function readTheme() {
  const pages = await fetch('http://127.0.0.1:9479/json/list', {
    signal: AbortSignal.timeout(1500),
  }).then(response => response.json());
  const page = pages.find(p => p.type === 'page');
  if (!page) throw new Error('No Cowork page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP timeout')), 1500);
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP error'));
      });
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        id: 1, method: 'Runtime.evaluate', params: {
          // Preserve the measured field: data-theme was null, unlike className.
          // The oracle uses persisted config.theme, not this CSS attribute.
          expression: '(async()=>({theme:(await window.electronAPI.config.get()).theme,cssTheme:document.documentElement.getAttribute("data-theme"),observedAt:Date.now()}))()',
          awaitPromise: true, returnByValue: true,
        },
      })));
      socket.addEventListener('message', event => {
        const data = JSON.parse(event.data);
        if (data.id !== 1) return;
        clearTimeout(timer);
        if (data.result?.result?.value) resolve(data.result.result.value);
        else reject(new Error('No theme value'));
      });
    });
  } finally {
    socket.close();
  }
}

for (let i = 0; i < 7200; i++) {
  if (await exists(path.join(root, 'B3/cleanup.json'))) break;
  for (const run of runs) {
    const dir = path.join(root, run);
    if (!(await exists(path.join(dir, '12-before.json'))) || await exists(path.join(dir, 'cleanup.json'))) continue;
    try {
      const value = await readTheme();
      await fs.appendFile(path.join(dir, '12-config-timeline.ndjson'), JSON.stringify({
        source: 'Read-only config.get during case 12', ...value,
      }) + '\n');
    } catch {
      // App shutdown is expected after the final capture; no invented sample.
    }
  }
  await delay(1000);
}
