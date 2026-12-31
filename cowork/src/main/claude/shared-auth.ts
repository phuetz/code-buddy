import { AuthStorage, ModelRegistry } from '@mariozechner/pi-coding-agent';

// Runtime keys are mutable. A concurrent turn must never overwrite another session's key.
export function createSessionAuthStorage(): AuthStorage {
  return AuthStorage.inMemory();
}

export { AuthStorage, ModelRegistry };
