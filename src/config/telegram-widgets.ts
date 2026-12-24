import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import defaults from './data/telegram-widgets.json' with { type: 'json' };

const schema = z.object({
  htmlBytes: z.number().int().positive().max(32768),
  compressedBytes: z.number().int().positive().max(4096),
  stateBytes: z.number().int().positive().max(1024),
  queryBytes: z.number().int().positive().max(64),
  updateIntervalMs: z.number().int().min(1000),
  requestTimeoutMs: z.number().int().positive().max(15000),
  maxQueriesPerApproval: z.number().int().positive().max(1000),
  maxApprovalRecords: z.number().int().positive().max(10000),
  approvalRetentionMs: z.number().int().positive().max(3600000),
  runHtml: z.string().min(1),
  approvalHtml: z.string().min(1),
}).strict();
export type TelegramWidgetsConfig = z.infer<typeof schema>;
export function widgetsEnabled(): boolean { return process.env.CODEBUDDY_TELEGRAM_WIDGETS === 'true'; }
export function loadTelegramWidgetsConfig(): TelegramWidgetsConfig {
  const file = process.env.CODEBUDDY_TELEGRAM_WIDGETS_CONFIG || join(homedir(), '.codebuddy', 'telegram-widgets.json');
  let override: unknown;
  try {
    override = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (isMissingConfigFile(file, error)) return schema.parse(defaults);
    logger.warn(`Telegram widgets overlay ignored: ${file} (${(error as Error).message})`);
    return schema.parse(defaults);
  }
  const partial = schema.partial().parse(override);
  return schema.parse({ ...defaults, ...partial });
}
