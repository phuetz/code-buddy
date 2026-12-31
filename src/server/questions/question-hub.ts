import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../../utils/atomic-write.js';

export type QuestionClass = 'info' | 'confirmation' | 'irreversible' | 'argent';
export type AnswerSource = 'android' | 'alexa-touch' | 'alexa-voice';
export type QuestionStatus = 'pending' | 'answered' | 'expired' | 'cancelled';
export interface QuestionChoice { id: string; texte: string }
export interface SharedQuestion {
  id: string;
  texte: string;
  choix: QuestionChoice[];
  expiresAt: number;
  classe: QuestionClass;
  status: QuestionStatus;
  answer?: { choix: string; source: AnswerSource; at: number };
}
export type AnswerStatus = 'accepted' | 'already_answered' | 'expired' | 'cancelled'
  | 'unknown' | 'invalid_choice' | 'voice_forbidden' | 'money_forbidden';
export interface AnswerResult { status: AnswerStatus; question?: SharedQuestion }

function isDeadProcess(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Single server owns decisions. Receiver never writes this snapshot.
 * The queue covers read/modify/durable rename/notification, not just the write.
 * A restarted server cancels old prompts: executable continuations are gone.
 */
export class QuestionHub {
  private questions: SharedQuestion[] = [];
  private initialized = false;
  private owner: FileHandle | undefined;
  private closed = false;
  private tail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(q: SharedQuestion) => void>();

  constructor(readonly file: string, private now: () => number = Date.now) {}

  subscribe(listener: (q: SharedQuestion) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Question hub closed'));
    const current = this.tail.then(async () => {
      if (!this.initialized) {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        this.owner = await this.takeOwnership();
        await this.owner.writeFile(String(process.pid));
        try {
          const raw: unknown = JSON.parse(await readFile(this.file, 'utf8'));
          if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== 1
            || !('questions' in raw) || !Array.isArray(raw.questions)
            || raw.questions.length > 128) throw new Error('Invalid question snapshot');
          this.questions = raw.questions.map((row: SharedQuestion) => {
            validateQuestion(row);
            return { ...row, status: row.status === 'pending' ? 'cancelled' : row.status };
          });
          await writeJsonAtomic(this.file, { version: 1, questions: this.questions }, { mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            await this.owner.close();
            this.owner = undefined;
            await unlink(`${this.file}.owner`);
            throw error;
          }
        }
        this.initialized = true;
      }
      return operation();
    });
    this.tail = current.catch(() => undefined);
    return current;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    if (this.owner) {
      await this.owner.close();
      this.owner = undefined;
      await unlink(`${this.file}.owner`);
    }
  }

  /** Exclusive lock on the snapshot. One left by a process that died is taken over. */
  private async takeOwnership(): Promise<FileHandle> {
    const lock = `${this.file}.owner`;
    try {
      return await open(lock, 'wx', 0o600);
    } catch (error) {
      const pid = Number(await readFile(lock, 'utf8').catch(() => ''));
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !isDeadProcess(pid)) throw error;
      // Only one starter may replace the dead lock, or two could each remove the other's.
      const guard = await open(`${lock}.recover`, 'wx', 0o600);
      try {
        if (Number(await readFile(lock, 'utf8')) !== pid) throw error;
        await unlink(lock);
        return await open(lock, 'wx', 0o600);
      } finally {
        await guard.close();
        await unlink(`${lock}.recover`);
      }
    }
  }

  private async commit(next: SharedQuestion[], changed: SharedQuestion[]): Promise<void> {
    await writeJsonAtomic(this.file, { version: 1, questions: next }, { mode: 0o600 });
    this.questions = next;
    for (const q of changed) for (const listener of this.listeners) {
      // A disconnected UI must not turn a durable answer into an HTTP failure.
      try { listener(structuredClone(q)); } catch { /* delivery is best effort */ }
    }
  }

  publish(input: Omit<SharedQuestion, 'id' | 'status' | 'answer'>): Promise<SharedQuestion> {
    return this.run(async () => {
      const q: SharedQuestion = { ...structuredClone(input), id: randomUUID(), status: 'pending' };
      validateQuestion(q);
      if (q.expiresAt <= this.now() || q.expiresAt > this.now() + 86_400_000) throw new Error('Invalid expiry');
      const active = this.questions.filter(row => row.status === 'pending' && row.expiresAt > this.now());
      if (active.length >= 64) throw new Error('Too many pending questions');
      const inactive = this.questions.filter(row => !active.includes(row)).slice(-63);
      await this.commit([...inactive, ...active, q], [q]);
      return structuredClone(q);
    });
  }

  get(id: string): Promise<SharedQuestion | undefined> {
    return this.run(async () => structuredClone(this.questions.find(q => q.id === id)));
  }

  listPending(): Promise<SharedQuestion[]> {
    return this.run(async () => structuredClone(this.questions.filter(q => q.status === 'pending' && q.expiresAt > this.now())));
  }

  answer(id: string, choice: string, source: AnswerSource): Promise<AnswerResult> {
    return this.run(async () => {
      const q = this.questions.find(row => row.id === id);
      if (!q) return { status: 'unknown' };
      if (q.status !== 'pending') return { status: q.status === 'answered' ? 'already_answered' : q.status };
      if (q.expiresAt <= this.now()) {
        await this.replace({ ...q, status: 'expired' });
        return { status: 'expired' };
      }
      if (source !== 'android' && q.classe === 'argent') return { status: 'money_forbidden' };
      if (source === 'alexa-voice' && q.classe !== 'info') return { status: 'voice_forbidden' };
      if (!['android', 'alexa-touch', 'alexa-voice'].includes(source) || !q.choix.some(c => c.id === choice)) {
        return { status: 'invalid_choice' };
      }
      const next: SharedQuestion = { ...q, status: 'answered', answer: { choix: choice, source, at: this.now() } };
      await this.replace(next);
      return { status: 'accepted', question: structuredClone(next) };
    });
  }

  finish(id: string, status: 'expired' | 'cancelled'): Promise<void> {
    return this.run(async () => {
      const q = this.questions.find(row => row.id === id);
      if (q?.status === 'pending') await this.replace({ ...q, status });
    });
  }

  private async replace(q: SharedQuestion): Promise<void> {
    await this.commit(this.questions.map(row => row.id === q.id ? q : row), [q]);
  }
}

function validateQuestion(q: SharedQuestion): void {
  const text = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0
    && [...value].length <= max && !/[<>\p{Cc}\p{Cf}]/u.test(value);
  if (!q || !text(q.id, 80) || !text(q.texte, 300)
    || !['info', 'confirmation', 'irreversible', 'argent'].includes(q.classe)
    || !['pending', 'answered', 'expired', 'cancelled'].includes(q.status)
    || !Number.isSafeInteger(q.expiresAt) || !Array.isArray(q.choix) || q.choix.length < 2 || q.choix.length > 4
    || q.choix.some(c => !c || !/^[a-zA-Z0-9_-]{1,40}$/.test(c.id) || !text(c.texte, 80))
    || new Set(q.choix.map(c => c.id)).size !== q.choix.length) throw new Error('Invalid question');
}
