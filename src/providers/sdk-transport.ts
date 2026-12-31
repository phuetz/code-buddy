import { AsyncLocalStorage } from 'node:async_hooks';
import { guardedModelFetch } from './model-egress.js';

// Pi and Google's chat SDK use global fetch and expose no transport option.
// Only their asynchronous calls inherit the guard, even during concurrent turns.
const sdk = new AsyncLocalStorage<boolean>();
let active = 0;
let restore: (() => void) | undefined;

export async function withModelTransport<T>(send: () => Promise<T>): Promise<T> {
  if (!active) {
    const original = globalThis.fetch;
    const guarded = guardedModelFetch(original);
    const dispatch: typeof fetch = (input, init) =>
      sdk.getStore() ? guarded(input, init) : original(input, init);
    globalThis.fetch = dispatch;
    restore = () => {
      if (globalThis.fetch === dispatch) globalThis.fetch = original;
    };
  }
  active++;
  try {
    return await sdk.run(true, send);
  } finally {
    if (!--active) {
      restore?.();
      restore = undefined;
    }
  }
}
