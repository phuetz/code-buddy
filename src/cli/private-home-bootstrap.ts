/** Must be the CLI's first import: imports may initialize logging/configuration. */
import path from 'node:path';
import { writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { ensurePrivateOutputDirectory } from '../security/private-output.js';
import { isSecretBoundaryEnabled } from '../security/runtime-secrets.js';
import { boundaryDiagnostic } from '../security/secret-boundary.js';

if (isSecretBoundaryEnabled()) {
  try {
    ensurePrivateOutputDirectory(path.join(homedir(), '.codebuddy'));
  } catch (error) {
    writeSync(2, `${boundaryDiagnostic(error)}\n`);
    process.exit(78);
  }
}
