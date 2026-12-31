import { getPermissionModeManager } from '../../security/permission-modes.js';
import { getOperatingModeManager, OPERATING_PLAN_INTERACTION_TOOLS } from '../operating-modes.js';

/**
 * Whether the active operating and permission modes let the model see a tool.
 * Shared by the request surface and by `tool_search`: advertising a tool that
 * the next request will hide only wastes a round.
 */
export function isToolOfferedInCurrentMode(toolName: string): boolean {
  const operating = getOperatingModeManager();
  if (!operating.isToolAllowed(toolName)) return false;
  // Same predicate as checkPlan. isReadOnlyTool alone would hide the closed
  // posture list and would also auto-approve those tools in default mode if
  // the list were added there.
  const permissions = getPermissionModeManager();
  if (permissions.getMode() === 'plan') return permissions.isPlanCatalogueTool(toolName);
  if (operating.getMode() === 'plan') {
    return permissions.isPlanCatalogueTool(toolName) || OPERATING_PLAN_INTERACTION_TOOLS.has(toolName);
  }
  return true;
}
