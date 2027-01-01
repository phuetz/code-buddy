/**
 * Policy Resolver
 *
 * Resolves policy decisions for tools using hierarchical rules.
 * Resolution order (highest priority first):
 * 1. Explicit session overrides
 * 2. Global overrides
 * 3. Provider-specific rules (MCP, plugins)
 * 4. Agent-specific rules
 * 5. Profile rules (by priority)
 * 6. Default action
 */

import type {
  ToolGroup,
  PolicyAction,
  PolicyRule,
  PolicyDecision,
  PolicyContext,
  PolicyCondition,
  PolicySource,
  PolicyConfig,
} from './types.js';
import { isChildGroup } from './types.js';
import { getToolGroups } from './tool-groups.js';
import { getProfileRules } from './profiles.js';

/** Shared rule ordering. Only the Node resolver evaluates conditional policies. */
export abstract class PolicyRules<Context extends PolicyContext> {
  constructor(protected config: PolicyConfig) {}

  protected abstract evaluateConditions(
    conditions: PolicyCondition[] | undefined,
    context: Context,
    action: PolicyAction,
    asking: boolean,
  ): boolean;

  protected policyGroups(toolName: string): ToolGroup[] {
    let groups = getToolGroups(toolName);

    // Add provider groups if applicable
    if (toolName.startsWith('mcp__')) {
      groups = [...groups, 'group:mcp'];
    } else if (toolName.startsWith('plugin__')) {
      groups = [...groups, 'group:plugin'];
    }

    return groups;
  }

  protected resolveRules(toolName: string, fullContext: Context, asking = false): PolicyDecision {
    // 1. Check session overrides (highest priority)
    if (fullContext.sessionOverrides?.has(toolName)) {
      return this.createDecision(
        fullContext.sessionOverrides.get(toolName)!,
        'Session override',
        'session'
      );
    }

    // 2. Check global overrides
    if (fullContext.globalOverrides?.has(toolName)) {
      return this.createDecision(
        fullContext.globalOverrides.get(toolName)!,
        'Global override',
        'global'
      );
    }

    // Check for tool-specific global rule
    const globalToolRule = this.config.globalRules.find(
      r => r.group === toolName as unknown as ToolGroup
    );
    if (globalToolRule && this.evaluateConditions(globalToolRule.conditions, fullContext, globalToolRule.action, asking)) {
      return this.createDecision(
        globalToolRule.action,
        globalToolRule.reason || 'Global rule',
        'global',
        globalToolRule
      );
    }

    // 3. Check provider-specific rules (for MCP/plugin tools)
    if (fullContext.provider) {
      const providerRules = this.config.providerRules[fullContext.provider];
      if (providerRules) {
        const decision = this.resolveFromRules(providerRules, fullContext, 'provider', asking);
        if (decision) return decision;
      }
    }

    // 4. Check agent-specific rules
    if (fullContext.agentId) {
      const agentRules = this.config.agentRules[fullContext.agentId];
      if (agentRules) {
        const decision = this.resolveFromRules(agentRules, fullContext, 'agent', asking);
        if (decision) return decision;
      }
    }

    // 5. Check global rules by group
    const globalGroupDecision = this.resolveFromRules(
      this.config.globalRules,
      fullContext,
      'global',
      asking
    );
    if (globalGroupDecision) return globalGroupDecision;

    // 6. Check profile rules
    const profileRules = getProfileRules(this.config.activeProfile);
    const profileDecision = this.resolveFromRules(profileRules, fullContext, 'profile', asking);
    if (profileDecision) return profileDecision;

    // 7. Fall back to default action
    return this.createDecision(
      this.config.defaultAction,
      'No matching rule found, using default',
      'default'
    );
  }

  /**
   * Resolve from a list of rules
   */
  private resolveFromRules(
    rules: PolicyRule[],
    context: Context,
    source: PolicySource,
    asking: boolean
  ): PolicyDecision | null {
    // Sort rules by priority (highest first)
    const sortedRules = [...rules].sort(
      (a, b) => (b.priority || 0) - (a.priority || 0)
    );

    // Find best matching rule
    for (const rule of sortedRules) {
      if (this.ruleMatches(rule, context)) {
        if (this.evaluateConditions(rule.conditions, context, rule.action, asking)) {
          return this.createDecision(
            rule.action,
            rule.reason || `Matched rule for ${rule.group}`,
            source,
            rule
          );
        }
      }
    }

    return null;
  }

  /**
   * Check if a rule matches the context
   */
  private ruleMatches(rule: PolicyRule, context: PolicyContext): boolean {
    // Check if any of the tool's groups match the rule's group
    for (const group of context.groups) {
      if (isChildGroup(group, rule.group)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Create a policy decision
   */
  private createDecision(
    action: PolicyAction,
    reason: string,
    source: PolicySource,
    rule?: PolicyRule
  ): PolicyDecision {
    return {
      action,
      reason,
      source,
      rule,
      timestamp: new Date(),
    };
  }
}

/** Fleet profiles contain group rules only. Never silently skip a new condition. */
export class ProfilePreview extends PolicyRules<PolicyContext> {
  resolve(toolName: string): PolicyDecision {
    return this.resolveRules(toolName, { toolName, groups: this.policyGroups(toolName) });
  }

  protected evaluateConditions(conditions: PolicyCondition[] | undefined): boolean {
    if (conditions?.length) throw new Error('Conditional policies require PolicyResolver');
    return true;
  }
}
