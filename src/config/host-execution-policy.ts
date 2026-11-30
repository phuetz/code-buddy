import { z } from 'zod';
import bundled from './data/host-execution-policy.json' with { type: 'json' };
import { ALL_TOOL_GROUPS, type ToolGroup } from '../security/tool-policy/types.js';
import { TOOL_ALIASES } from '../tools/registry/tool-alias-map.js';

const schema = z.record(z.string().min(1), z.object({
  actions: z.array(z.string().min(1)).min(1).nullable(),
  groups: z.array(z.custom<ToolGroup>(value =>
    typeof value === 'string' && ALL_TOOL_GROUPS.includes(value as ToolGroup))).min(1),
}).strict());

/** Invalid bundled security data fails closed during startup; no project overlay. */
export const HOST_EXECUTION_POLICY = schema.parse(bundled);

export function requiresFreshHostApproval(toolName: string, args: Record<string, unknown>): boolean {
  const entry = HOST_EXECUTION_POLICY[TOOL_ALIASES[toolName] ?? toolName];
  return entry !== undefined && (entry.actions === null ||
    (typeof args.action === 'string' && entry.actions.includes(args.action)));
}
