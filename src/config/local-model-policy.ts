import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isMissingConfigFile } from '../utils/config-file.js';
import bundled from './data/local-model-policy.json' with { type: 'json' };
import { logger } from '../utils/logger.js';

const sizePreferences = z.object({
  recommendedMinParamsB: z.number().positive(),
  recommendedMaxParamsB: z.number().positive(),
}).strict();
// IDs and quantizations become local filenames; repository names are HF path segments.
const filenamePart = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const recommendation = z.object({
  id: filenamePart,
  name: z.string().min(1).regex(/^[^/\\?#]+$/),
  size: z.enum(['1b', '3b', '7b', '8b', '13b', '14b', '30b', '34b', '70b']),
  parameterCount: z.number().positive(),
  description: z.string().min(1),
  huggingFaceRepo: z.string().regex(/^[\w-][\w.-]*\/[\w-][\w.-]*$/),
  defaultQuantization: filenamePart,
  supportedQuantizations: z.array(filenamePart).nonempty(),
  contextLength: z.number().int().positive(),
  license: z.string().min(1),
  tags: z.array(z.string().min(1)),
}).strict().refine(model => model.supportedQuantizations.includes(model.defaultQuantization));
const nonEmptyText = z.string().refine(value => value.trim().length > 0);
const speculativePair = z.object({
  draft: nonEmptyText,
  target: nonEmptyText,
  description: nonEmptyText,
  expectedSpeedup: z.number().positive(),
}).strict();
const speculativeDecoding = z.object({
  defaultDraftModel: nonEmptyText,
  defaultTargetModel: nonEmptyText,
  recommendedPairs: z.array(speculativePair).nonempty(),
}).strict();
const hardwareModelSpec = z.object({
  name: nonEmptyText,
  paramsBillions: z.number().positive(),
  numLayers: z.number().int().positive(),
  numKvHeads: z.number().int().positive(),
  headDim: z.number().int().positive(),
  defaultContext: z.number().int().positive(),
  maxContext: z.number().int().positive(),
}).strict();
export const robotGpuClientSchema = z.enum(['voice', 'eyes', 'vlm', 'fleet']);
const positiveInt = z.number().int().positive();
const robotGpuAdmission = z.object({
  managedLimitMiB: positiveInt.max(bundled.robotGpuAdmission.managedLimitMiB),
  minimumFreeMiB: positiveInt.min(bundled.robotGpuAdmission.minimumFreeMiB),
  reachyReservationMiB: positiveInt,
  probeTimeoutMs: positiveInt,
  priority: z.array(robotGpuClientSchema).length(robotGpuClientSchema.options.length)
    .refine(order => new Set(order).size === robotGpuClientSchema.options.length),
}).strict().refine(policy => policy.reachyReservationMiB <= policy.managedLimitMiB);
export type RobotGpuPolicy = z.infer<typeof robotGpuAdmission>;
const fields = sizePreferences.extend({
  recommendedModels: z.array(recommendation).nonempty()
    .refine(models => new Set(models.map(model => model.id)).size === models.length),
  ollamaLocalDefault: nonEmptyText,
  webLlmModels: z.array(nonEmptyText).nonempty(),
  speculativeDecoding,
  knownModelSpecs: z.record(nonEmptyText, hardwareModelSpec),
  robotGpuAdmission,
});
const schema = fields.refine(value => value.recommendedMinParamsB <= value.recommendedMaxParamsB);

/** Optional per-user overlay; a malformed recommendation never breaks setup. */
export function loadLocalModelCatalogue(env: NodeJS.ProcessEnv = process.env): z.infer<typeof schema> {
  const defaults = schema.parse(bundled);
  const filename = join(env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir(), '.codebuddy', 'models', 'local-model-policy.json');
  try {
    return schema.parse({ ...defaults, ...fields.partial().parse(JSON.parse(readFileSync(filename, 'utf8'))) });
  } catch (error) {
    if (!isMissingConfigFile(filename, error)) logger.warn(`Local model policy overlay ignored: ${filename}`);
    return defaults;
  }
}

export function loadLocalModelPolicy(env: NodeJS.ProcessEnv = process.env): z.infer<typeof sizePreferences> {
  const { recommendedMinParamsB, recommendedMaxParamsB } = loadLocalModelCatalogue(env);
  return { recommendedMinParamsB, recommendedMaxParamsB };
}
