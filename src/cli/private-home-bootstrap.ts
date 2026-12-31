/** Must be the CLI's first import: imports may initialize logging/configuration. */
import { writeSync } from 'node:fs';
import { ensurePrivateOutputDirectory } from '../security/private-output.js';
import { isSecretBoundaryEnabled } from '../security/runtime-secrets.js';
import { boundaryDiagnostic } from '../security/secret-boundary.js';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';

if (isSecretBoundaryEnabled()) {
  try {
    ensurePrivateOutputDirectory(getCodeBuddyProfilePath());
  } catch (error) {
    writeSync(2, `${boundaryDiagnostic(error)}\n`);
    process.exit(78);
  }
}
