/**
 * Side-effect module imported FIRST by the CLI entries (`cli-boot.ts`,
 * `index.ts`): snapshot the operator-only variables before any module can load
 * a `.env` (audit 2026-10-21, finding 1). See `operator-env-snapshot.ts`.
 */
import { captureOperatorOnlyEnv } from './operator-env-snapshot.js';

import './local-network.js';

captureOperatorOnlyEnv();
