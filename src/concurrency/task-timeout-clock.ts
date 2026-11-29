import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';

/** One clock per task attempt, shared only with its async descendants. */
export class TaskTimeoutClock extends EventEmitter {
  private depth = 0;

  get paused(): boolean { return this.depth > 0; }

  run<T>(work: () => Promise<T>): Promise<T> {
    return taskTimeoutClock.run(this, work);
  }

  pause(): () => void {
    if (this.depth++ === 0) this.emit('change');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.depth === 0) this.emit('change');
    };
  }
}

const taskTimeoutClock = new AsyncLocalStorage<TaskTimeoutClock>();

/** Human review consumes no execution budget, and pauses only its own task. */
export async function pauseLaneTimeoutWhile<T>(review: () => Promise<T>): Promise<T> {
  const resume = taskTimeoutClock.getStore()?.pause();
  try {
    return await review();
  } finally {
    resume?.();
  }
}
