import { installLocalNetworkGuard } from './local-network.js';
import fs from 'node:fs';
import path from 'node:path';
import * as dotenv from 'dotenv';
import { restoreOperatorOnlyEnv } from './operator-env-snapshot.js';
import { allowProjectConfig } from './project-trust.js';

/**
 * Load the `.env` of a folder; variables already set win. The only way to do it:
 * a repository chooses the content of this file. An address, a proxy, a setting
 * or even a key would decide where the conversation goes and on whose account, so
 * nothing is read until the folder is approved.
 */
export function loadProjectEnv(directory: string): void {
  const file = path.resolve(directory, '.env');
  if (fs.existsSync(file) && allowProjectConfig(directory, '.env')) dotenv.config({ path: file });
  // Even approved, a .env never sets an operator-only variable (CODEBUDDY_TRUST_PROJECT).
  restoreOperatorOnlyEnv();
  installLocalNetworkGuard();
}
