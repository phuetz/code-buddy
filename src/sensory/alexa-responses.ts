import { renderOutput } from '../conversation/output-presentation.js';
/** Prepared Alexa terminal: bounded JSONL snapshot, keyed by the original request id. */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeFileAtomic } from '../utils/atomic-write.js';

export function shortAlexaText(text: string): string {
  const plain = renderOutput(text, 'spoken')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&')
    .replace(/<[^>]*>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}*_`#~>|<>]/gu, ' ')
    .replace(/(^|\s)[-+]\s/g, '$1')
    .replace(/\s+/g, ' ').trim();
  return [...plain].slice(0, 300).join('');
}

interface PreparedResponse { texte: string; ordre: number }
const queues = new Map<string, Promise<void>>();

/** Undefined means no filesystem access at all. One resident writer, shared in-process queue. */
export function createAlexaResponseWriter(env: NodeJS.ProcessEnv):
  ((request: string, answer: string) => Promise<void>) | undefined {
  if (env.CODEBUDDY_ALEXA_RESPONSES !== 'true') return undefined;
  const path = resolve(env.CODEBUDDY_ALEXA_RESPONSES_PATH ||
    join(homedir(), '.local/share/lisa-entree-alexa/reponses.jsonl'));
  const inbox = resolve(env.CODEBUDDY_ALEXA_INBOX_PATH || join(homedir(), '.local/share/lisa-entree-alexa/boite.jsonl'));
  const protectedPaths = [inbox, resolve(env.CODEBUDDY_ALEXA_INBOX_STATE || `${inbox}.lisa-state.json`)];
  if (protectedPaths.includes(path)) throw new Error('Alexa responses must differ from inbox and state');
  return (request, answer) => {
    const previous = queues.get(path) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      if (!request || request.length > 512) throw new Error('Invalid Alexa response id');
      const responses = new Map<string, PreparedResponse>();
      let data = '';
      try {
        const info = await stat(path);
        for (const protectedPath of protectedPaths) {
          const other = await stat(protectedPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
          });
          if (other && other.ino === info.ino && other.dev === info.dev) {
            throw new Error('Alexa responses alias inbox or state');
          }
        }
        if (info.size > 256 * 1024) throw new Error('Alexa response snapshot too large');
        data = await readFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      // Only complete lines survive an interrupted legacy/manual write.
      for (const line of data.split('\n').slice(0, -1)) {
        try {
          const entry: unknown = JSON.parse(line);
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          for (const [id, value] of Object.entries(entry)) {
            const row = value as Partial<PreparedResponse> | null;
            if (row && typeof row.texte === 'string' && Number.isSafeInteger(row.ordre) && row.ordre! > 0) {
              responses.set(id, row as PreparedResponse);
            }
          }
        } catch { /* A malformed line cannot hide the other completed answers. */ }
      }
      if (responses.has(request)) return;
      const texte = shortAlexaText(answer);
      if (!texte) throw new Error('Empty prepared Alexa response');
      const ordre = Math.max(0, ...[...responses.values()].map(row => row.ordre)) + 1;
      responses.set(request, { texte, ordre });
      const snapshot = [...responses].sort((a, b) => a[1].ordre - b[1].ordre).slice(-64)
        .map(([id, value]) => JSON.stringify({ [id]: value })).join('\n') + '\n';
      await writeFileAtomic(path, snapshot);
    });
    const settled = current.catch(() => {});
    queues.set(path, settled);
    void settled.then(() => { if (queues.get(path) === settled) queues.delete(path); });
    return current;
  };
}
