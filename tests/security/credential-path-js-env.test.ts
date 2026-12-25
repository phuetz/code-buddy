/**
 * Banc de la première heure v2 (19/10, F11) : `cat > test.mjs <<'EOF' …
 * { ...process.env } … EOF` était refusé trois fois de suite
 * (« Access to a credential/secret file blocked: ...process.env ») : le
 * jeton JavaScript se terminait par `.env` et était résolu comme un fichier
 * de secrets. Seules les expressions `process.env` et `import.meta.env`
 * sont exemptées ; un vrai fichier `.env` reste refusé.
 */
import { describe, expect, it } from 'vitest';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';

describe('credential path detection and JavaScript env expressions', () => {
  it.each([
    "cat > test/liste.test.mjs <<'EOF'\nconst env = { ...process.env, LISTE: dir };\nEOF",
    "node -e 'console.log(process.env.HOME)'",
    "cat > vite.config.mjs <<'EOF'\nconst mode = import.meta.env;\nEOF",
    "cat > a.mjs <<'EOF'\nspawn(cmd, { env: {...process.env} });\nEOF",
  ])('does not block a JavaScript env expression: %s', (command) => {
    expect(findCredentialPathInCommand(command, 'linux')).toBeNull();
  });

  it.each([
    'cat .env',
    'cat ./config/.env',
    'cat prod.env',
    'grep -r KEY .env.local',
  ])('still blocks a real env file: %s', (command) => {
    expect(findCredentialPathInCommand(command, 'linux')).not.toBeNull();
  });
});
