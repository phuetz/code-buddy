// Node 22+. Only the profile and optional port belong on the command line.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';

function request(port, headers) {
  return new Promise((resolve, reject) => {
    const req = get({
      hostname: '127.0.0.1', port, path: '/status', agent: false, headers,
      signal: AbortSignal.timeout(4500),
    }, async res => {
      try {
        let body = '';
        for await (const chunk of res) {
          body += chunk;
          if (body.length > 65536) throw new Error();
        }
        resolve({ status: res.statusCode, proof: res.headers['x-nav-proof'], body });
      } catch {
        reject();
      }
    });
    req.on('error', reject);
  });
}

async function status(profile, port) {
  const file = join(profile, `nav-status-${port}.json`);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 1024 || info.nlink !== 1) return;
  if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) return;
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data.port !== port || typeof data.token !== 'string' || !/^[a-f0-9]{64}$/.test(data.token)) return;
  const nonce = randomBytes(32).toString('hex');
  const challenge = await request(port, { 'X-Nav-Challenge': nonce });
  if (challenge.status !== 401 || typeof challenge.proof !== 'string' ||
      !/^[a-f0-9]{64}$/.test(challenge.proof)) return;
  const expected = createHmac('sha256', data.token).update('cowork/status/v1:' + nonce).digest();
  const proof = Buffer.from(challenge.proof, 'hex');
  if (!timingSafeEqual(proof, expected)) return;
  const reply = await request(port, { Authorization: 'Bearer ' + data.token });
  if (reply.status !== 200) return;
  const state = JSON.parse(reply.body);
  if (state.ok === true && Number.isSafeInteger(state.sessionCount) &&
      state.sessionCount >= 0 && !reply.body.includes(data.token)) return state;
}

const [, , profile, selected] = process.argv;
process.exitCode = 1;
try {
  const dir = lstatSync(profile);
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022)))) throw new Error();
  if (process.env.NODE_DEBUG) throw new Error();
  for (let port = 19888; port <= 19897; port++) {
    if (selected && selected !== String(port)) continue;
    const state = await status(profile, port).catch(() => undefined);
    if (state) {
      console.log(JSON.stringify(state));
      process.exitCode = 0;
      break;
    }
  }
} catch {
  // Never print file content, request options or a parser exception.
}
if (process.exitCode) console.error('État Cowork indisponible. Vérifiez le profil, le jeton et le port, puis désactivez NODE_DEBUG.');
