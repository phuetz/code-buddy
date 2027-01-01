import type {
  PolicyAction,
  PolicyRule,
  PolicyDecision,
  PolicyContext,
  PolicyCondition,
  PolicyConfig,
} from './types.js';
import { restrictionPath } from '../path-comparison.js';
import { createPathLookup, matchesPathPattern, patternPath } from '../protected-project-paths.js';
import { PolicyRules } from './policy-rules.js';

type Resolution = PolicyContext & { paths: ReturnType<typeof createPathLookup> };

// ============================================================================
// Policy Resolver
// ============================================================================

/**
 * Resolves policy decisions for tools
 */
export class PolicyResolver extends PolicyRules<Resolution> {
  /**
   * Resolve policy for a tool
   * @param toolName Tool name to check
   * @param context Additional context for resolution
   * @returns Policy decision
   */
  resolve(toolName: string, context?: Partial<PolicyContext>): PolicyDecision {
    const fullContext = this.buildContext(toolName, context);
    const decision = this.resolveRules(toolName, fullContext);
    if (decision.action !== 'allow' || fullContext.sessionOverrides?.has(toolName)
      || fullContext.globalOverrides?.has(toolName)) {
      return decision;
    }
    // Read the rules again with `**` in confirm rules covering every depth.
    // Priority and level apply as usual, and it only turns an allow into a
    // question.
    const asked = this.resolveRules(toolName, fullContext, true);
    return asked.action === 'confirm' ? asked : decision;
  }

  /**
   * Evaluate conditions for a rule
   */
  protected evaluateConditions(
    conditions: PolicyCondition[] | undefined,
    context: Resolution,
    action: PolicyRule['action'] = 'allow',
    asking = false
  ): boolean {
    if (!conditions || conditions.length === 0) {
      return true;
    }

    // All conditions must match (AND logic)
    for (const condition of conditions) {
      // The wide reading of `**` is used only where matching more restricts more.
      // A confirm rule is matched widely only in the second reading, so that it
      // never takes the place of a refusal.
      const restricts = action === 'allow' ? Boolean(condition.negate)
        : (action === 'deny' || asking) && !condition.negate;
      const result = this.evaluateCondition(condition, context, restricts, action === 'confirm' && !asking);
      if (condition.negate ? result : !result) {
        return false;
      }
    }

    return true;
  }

  /**
   * Evaluate a single condition
   */
  private evaluateCondition(
    condition: PolicyCondition,
    context: Resolution,
    restricts: boolean,
    originalConfirm: boolean,
  ): boolean {
    const args = context.args || {};

    switch (condition.type) {
      case 'path': {
        // Check if path argument matches pattern
        const pathArg = args.path || args.file || args.target;
        if (typeof pathArg !== 'string') return false;
        // The first pass preserves the original precedence of a refusal.
        if (originalConfirm) return this.originalGlob(pathArg, condition.value);
        // Keep the historical match as a prerequisite, never as the only
        // proof of a grant. Punctuation in cwd is not part of this test.
        if (!restricts && !this.originalGlob(pathArg, condition.value)) return false;
        if (restricts && condition.negate && !context.paths.canonical(pathArg)) return true;
        // A wider reading may only restrict. Keep exact raw refusals too.
        const normalize = (value: string) => restricts ? restrictionPath(patternPath(value)).key : patternPath(value);
        const matches = (file: string, pattern: string) => {
          const value = normalize(file), rule = normalize(pattern);
          return this.matchGlob(value, rule) || (restricts && this.matchAnyDepth(value, rule));
        };
        const direct = matches(pathArg, condition.value);
        if (restricts && (direct || this.originalGlob(pathArg, condition.value) ||
          this.matchAnyDepth(pathArg, condition.value))) return true;
        if (!restricts && !direct) return false;
        return matchesPathPattern(pathArg, condition.value, process.cwd(), restricts, matches, context.paths);
      }

      case 'command': {
        // Check if command argument matches pattern
        const cmdArg = args.command || args.cmd;
        if (typeof cmdArg !== 'string') return false;
        return cmdArg.includes(condition.value);
      }

      case 'pattern': {
        // Check if any string argument matches regex pattern
        const regex = new RegExp(condition.value, 'i');
        for (const value of Object.values(args)) {
          if (typeof value === 'string' && regex.test(value)) {
            return true;
          }
        }
        return false;
      }

      case 'time': {
        // Check time-based condition (e.g., "business-hours")
        return this.evaluateTimeCondition(condition.value);
      }

      case 'custom': {
        // Custom conditions can be added here
        return true;
      }

      default:
        return true;
    }
  }

  // The legacy reader interpreted regex punctuation in the supplied rule.
  // Preserve its refusals and precedence, but never feed it the project root.
  private originalGlob(path: string, pattern: string): boolean {
    try {
      return this.matchGlob(path, pattern, true);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  }

  private matchGlob(path: string, pattern: string, original = false): boolean {
    if (!original) pattern = pattern.replace(/[+^{}$()|[\]\\]/g, '\\$&');
    const regexPattern = pattern
      .replace(/\./g, '\\.')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '.');

    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(path);
  }

  private matchAnyDepth(path: string, pattern: string): boolean {
    const source = pattern.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => {
      if (part === '**/') return '(?:[^/]*/)*';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      if (part === '?') return '.';
      return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }).join('');
    return new RegExp(`^${source}$`).test(path);
  }

  /**
   * Evaluate time-based condition
   */
  private evaluateTimeCondition(value: string): boolean {
    const now = new Date();
    const hour = now.getHours();
    const day = now.getDay();

    switch (value) {
      case 'business-hours':
        return day >= 1 && day <= 5 && hour >= 9 && hour < 17;
      case 'weekend':
        return day === 0 || day === 6;
      case 'night':
        return hour < 6 || hour >= 22;
      default:
        return true;
    }
  }

  /**
   * Build full context from partial input
   */
  private buildContext(
    toolName: string,
    partial?: Partial<PolicyContext>
  ): Resolution {
    return {
      toolName,
      groups: this.policyGroups(toolName),
      ...partial,
      paths: createPathLookup(),
    };
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<PolicyConfig>): void {
    Object.assign(this.config, config);
  }

  /**
   * Get current configuration
   */
  getConfig(): PolicyConfig {
    return { ...this.config };
  }

  /**
   * Check if action allows operation
   */
  static isAllowed(decision: PolicyDecision): boolean {
    return decision.action === 'allow';
  }

  /**
   * Check if action requires confirmation
   */
  static requiresConfirmation(decision: PolicyDecision): boolean {
    return decision.action === 'confirm';
  }

  /**
   * Check if action denies operation
   */
  static isDenied(decision: PolicyDecision): boolean {
    return decision.action === 'deny';
  }
}

// ============================================================================
// Batch Resolution
// ============================================================================

/**
 * Resolve policies for multiple tools
 */
export function resolveMultiple(
  resolver: PolicyResolver,
  toolNames: string[],
  context?: Partial<PolicyContext>
): Map<string, PolicyDecision> {
  const results = new Map<string, PolicyDecision>();

  for (const toolName of toolNames) {
    results.set(toolName, resolver.resolve(toolName, context));
  }

  return results;
}

/**
 * Filter tools by policy
 */
export function filterByPolicy(
  resolver: PolicyResolver,
  toolNames: string[],
  action: PolicyAction,
  context?: Partial<PolicyContext>
): string[] {
  return toolNames.filter(name => {
    const decision = resolver.resolve(name, context);
    return decision.action === action;
  });
}

/**
 * Get allowed tools
 */
export function getAllowedTools(
  resolver: PolicyResolver,
  toolNames: string[],
  context?: Partial<PolicyContext>
): string[] {
  return toolNames.filter(name => {
    const decision = resolver.resolve(name, context);
    return decision.action !== 'deny';
  });
}
