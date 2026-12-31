import * as path from "path";
import * as os from "os";
import { EventEmitter } from "events";
import { getAnalyticsRepository, AnalyticsRepository } from '../database/repositories/analytics-repository.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from './atomic-write.js';
import { withFileLockSync } from './file-lock.js';
import { logger } from './logger.js';
import { MODEL_PRICE_DATA, LOCAL_NO_COST_MODEL_IDS } from '../config/model-price-data.js';
import { getPricingPer1k, hasModelPricing } from '../config/model-pricing.js';
import { isChatGptSubscriptionModel } from '../providers/chatgpt-subscription-model.js';

/**
 * Provider-level context that decides whether a request is truly billed as a
 * flat-fee subscription (ChatGPT OAuth / Codex Responses, Gemini CLI,
 * Antigravity CLI) or served by a local runtime (Ollama, LM Studio, vLLM).
 *
 * The model slug alone is NOT a reliable signal: `deepseek/deepseek-v4.1-flash`
 * looks "local" by prefix (`deepseek`) but is a paid OpenRouter model. When this
 * context is supplied by the agent (derived from the real client), it is
 * authoritative and overrides the slug heuristic.
 */
export interface CostBillingContext {
  /** The request is served by a local runtime (Ollama / LM Studio / vLLM). */
  localTarget?: boolean;
  /** Flat-fee backend: ChatGPT OAuth, Gemini/Antigravity/Claude CLI, or xAI OAuth. */
  subscriptionAuth?: boolean;
}

function isLocalNoCostModel(model: string): boolean {
  const id = model.toLowerCase();
  if (!id) return false;
  // Namespaced slugs (`deepseek/…`, `qwen/…`, `meta-llama/…`) are hosted
  // aggregator models (OpenRouter, Together, Fireworks…) billed per token, not
  // local runtimes — except the explicit `ollama/…` namespace.
  if (id.includes('/') && !id.startsWith('ollama/')) return false;
  return LOCAL_NO_COST_MODEL_IDS.exact.includes(id)
    || LOCAL_NO_COST_MODEL_IDS.prefixes.some(prefix => id.startsWith(prefix));
}

/**
 * Resolve the billing/pricing classification for a model.
 *
 * When `context` is provided it is authoritative. `subscription` means a
 * flat-fee backend (ChatGPT OAuth / Codex, Gemini CLI, Antigravity CLI,
 * Claude CLI, or xAI OAuth). A local runtime has a $0 `local` tariff, not a forfait.
 * A loopback proxy serving a catalogued paid model keeps that model tariff;
 * an unknown model on a local runtime must not receive a fictitious price.
 * Without context, only the historical local slug heuristic applies.
 */
export function resolveCostBilling(
  model: string,
  context?: CostBillingContext,
): { billing: ExtendedCostInfo['billing']; pricing: ExtendedCostInfo['pricing'] } {
  if (context) {
    if (context.subscriptionAuth) {
      return { billing: 'subscription', pricing: 'subscription' };
    }
    if (context.localTarget && (isLocalNoCostModel(model) || !hasModelPricing(model))) {
      return { billing: 'local', pricing: 'local' };
    }
    return { billing: 'pay-per-use', pricing: hasModelPricing(model) ? 'known' : 'unknown' };
  }
  if (isChatGptSubscriptionModel(model)) {
    return { billing: 'subscription', pricing: 'subscription' };
  }
  if (isLocalNoCostModel(model)) {
    return { billing: 'local', pricing: 'local' };
  }
  return { billing: 'pay-per-use', pricing: hasModelPricing(model) ? 'known' : 'unknown' };
}

/**
 * Counters and, when the provider sends one, the dollar amount it billed.
 * OpenRouter puts that amount in `usage.cost`. A finite value ≥ 0 wins over
 * the price table. Cached prompt tokens are priced at half only when no
 * invoice is present — a provider cache discount is not always 50 %.
 */
export interface ProviderReportedUsage {
  costParts?: import('../codebuddy/providers/anthropic-advisor.js').AdvisorCostPart[];
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cost?: number;
  reportedCostUsd?: number;
}

export interface ProviderCostUsage {
  role?: 'executor' | 'advisor';
  cachedTokens?: number;
  reportedCostUsd?: number;
  promptTokens: number;
  completionTokens: number;
  /** Authoritative USD cost supplied by the provider for this request. */
  cost?: number;
}

export interface BillingContext { local: boolean; subscription: boolean }


export interface TokenUsage {
  role?: 'executor' | 'advisor';
  inputTokens: number;
  outputTokens: number;
  model: string;
  timestamp: Date;
  cost: number;
  /** Whether this usage is based on provider-reported tokens (true) or local estimate (false) */
  estimated?: boolean;
  /** Pricing model used: 'known' | 'unknown' | 'subscription' | 'local' | 'reported' */
  pricing?: 'known' | 'unknown' | 'subscription' | 'local' | 'reported';
  /** Billing type: 'pay-per-use' | 'subscription' | 'local' */
  billing?: 'pay-per-use' | 'subscription' | 'local';
}

export interface CostReport {
  sessionCost: number;
  dailyCost: number;
  weeklyCost: number;
  monthlyCost: number;
  totalCost: number;
  sessionTokens: { input: number; output: number };
  modelBreakdown: Record<string, { cost: number; calls: number }>;
  recentUsage: TokenUsage[];
  /** Persisted monthly guardrail, when configured. */
  budgetLimit?: number;
  /** Persisted daily guardrail, when configured. */
  dailyLimit?: number;
}

/** Extended cost information with provenance metadata */
export interface ExtendedCostInfo {
  total: number;
  /** Whether the cost is based on provider-reported tokens (false) or local estimate (true) */
  estimated: boolean;
  /** Pricing model: 'known' (model has known pricing), 'unknown' (model not in pricing table), 'subscription' (forfait) */
  pricing: 'known' | 'unknown' | 'subscription' | 'local' | 'reported';
  /** Billing type: 'pay-per-use' or 'subscription' */
  billing: 'pay-per-use' | 'subscription' | 'local';
  /** Input tokens used for this cost calculation */
  inputTokens: number;
  /** Output tokens used for this cost calculation */
  outputTokens: number;
  /**
   * Catalogue price of these tokens when `billing` is `subscription`.
   * Not charged, and not added to the session cost that `MAX_COST` reads.
   * Absent for pay-per-use rows and for models with no price-table row.
   */
  apiEquivalentUsd?: number;
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Price-table dollars for one turn. Same formula for the bill and the subscription equivalent. */
function catalogueUsd(model: string, effectiveInput: number, completion: number, cached: number): number {
  const pricing = getPricingPer1k(model, effectiveInput);
  return ((effectiveInput - cached) / 1000) * pricing.inputPer1k
    + (cached / 1000) * (pricing.cachedInputPer1k ?? pricing.inputPer1k * 0.5)
    + (completion / 1000) * pricing.outputPer1k;
}

/** Headless JSON `cost` object. The equivalent is present only when it was computed. */
export function toHeadlessCost(info: Pick<ExtendedCostInfo, 'total' | 'estimated' | 'pricing' | 'billing' | 'apiEquivalentUsd'>): Record<string, unknown> {
  return {
    total: info.total,
    estimated: info.estimated,
    pricing: info.pricing,
    billing: info.billing,
    ...(typeof info.apiEquivalentUsd === 'number' ? { apiEquivalentUsd: info.apiEquivalentUsd } : {}),
  };
}



/**
 * One quote for both `calculateCost` and `calculateCostExtended`.
 * Order: flat-fee → local $0 tariff → provider invoice → price table.
 */
function quoteTurnCost(
  inputTokens: number,
  outputTokens: number,
  model: string,
  cachedTokens: number,
  providerUsage: ProviderReportedUsage | undefined,
  context: CostBillingContext | undefined,
): ExtendedCostInfo {
  const verdict = resolveCostBilling(model, context);
  const prompt = providerUsage?.promptTokens ?? inputTokens;
  const completion = finiteNonNegative(providerUsage?.completionTokens ?? outputTokens) ?? 0;
  const effectiveInput = finiteNonNegative(prompt) ?? 0;
  const cached = Math.min(effectiveInput, finiteNonNegative(providerUsage?.cachedTokens ?? (providerUsage ? 0 : cachedTokens)) ?? 0);
  const estimated = (inputTokens > 0 || outputTokens > 0 || providerUsage !== undefined)
    && verdict.billing === 'pay-per-use' && (providerUsage === undefined || verdict.pricing === 'unknown');

  if (verdict.billing === 'subscription') {
    const equivalent = hasModelPricing(model) ? catalogueUsd(model, effectiveInput, completion, cached) : 0;
    return {
      total: 0,
      estimated,
      pricing: 'subscription',
      billing: 'subscription',
      inputTokens: effectiveInput,
      outputTokens: completion,
      ...(equivalent > 0 ? { apiEquivalentUsd: equivalent } : {}),
    };
  }

  if (verdict.billing === 'local') {
    return {
      total: 0,
      estimated,
      pricing: 'local',
      billing: 'local',
      inputTokens: effectiveInput,
      outputTokens: completion,
    };
  }

  const reported = finiteNonNegative(providerUsage?.cost ?? providerUsage?.reportedCostUsd);
  if (reported !== undefined) {
    return {
      total: reported,
      estimated: false,
      pricing: 'reported',
      billing: 'pay-per-use',
      inputTokens: finiteNonNegative(prompt) ?? 0,
      outputTokens: completion,
    };
  }

  return {
    total: catalogueUsd(model, effectiveInput, completion, cached),
    estimated,
    pricing: verdict.pricing,
    billing: 'pay-per-use',
    inputTokens: effectiveInput,
    outputTokens: completion,
  };
}

const HISTORY_LOCK_BUSY = 'Cost history store busy';
const HISTORY_LOCK_ATTEMPTS = 50;
const HISTORY_LOCK_RETRY_MS = 20;

export interface CostConfig {
  budgetLimit?: number;        // Stop/warn when exceeded
  dailyLimit?: number;         // Daily spending limit
  alertThreshold?: number;     // Alert at this percentage of budget
  trackHistory: boolean;       // Store usage history
  historyDays: number;         // Days of history to keep
  /** Use SQLite database instead of JSON files */
  useSQLite: boolean;
}

export interface ModelPricing {
  inputPer1k: number;
  outputPer1k: number;
}

/** Compatibility view; built from the sole price table. */
const MODEL_PRICING: Record<string, ModelPricing> = Object.fromEntries(
  Object.keys(MODEL_PRICE_DATA).map(model => [model, {
    get inputPer1k() { return getPricingPer1k(model).inputPer1k; },
    get outputPer1k() { return getPricingPer1k(model).outputPer1k; },
  }]),
);

const DEFAULT_CONFIG: CostConfig = {
  trackHistory: true,
  historyDays: 30,
  alertThreshold: 0.8,
  useSQLite: true, // SQLite by default
};

/**
 * Cost Tracker - Track API usage and costs
 */
export class CostTracker extends EventEmitter {
  private config: CostConfig;
  private billingContext?: BillingContext;

  setBillingContext(context: BillingContext): void {
    this.billingContext = { ...context };
  }
  private configPath: string;
  private historyPath: string;
  private sessionUsage: TokenUsage[] = [];
  private history: TokenUsage[] = [];
  /** Rows recorded here that are not yet in cost-history.json. */
  private unsavedHistory: TokenUsage[] = [];
  private sessionStart: Date;
  private dbRepository: AnalyticsRepository | null = null;
  private _lastBudgetAlertTime = 0;

  constructor(config: Partial<CostConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.configPath = path.join(os.homedir(), ".codebuddy", "cost-config.json");
    this.historyPath = path.join(os.homedir(), ".codebuddy", "cost-history.json");
    this.sessionStart = new Date();

    // Initialize SQLite repository if enabled
    if (this.config.useSQLite) {
      try {
        this.dbRepository = getAnalyticsRepository();
      } catch {
        // Fallback to JSON if SQLite fails
        this.config.useSQLite = false;
      }
    }

    this.loadConfig();
    this.loadHistory();
  }

  private loadConfig(): void {
    try {
      const saved = readJsonAtomicSync<Partial<CostConfig> | null>(this.configPath, null, {
        mode: 0o600,
        isValid: (value): value is Partial<CostConfig> => Boolean(
          value && typeof value === 'object' && !Array.isArray(value),
        ),
      });
      if (saved) this.config = { ...this.config, ...saved };
    } catch (_error) {
      // Use defaults
    }
  }

  private saveConfig(): void {
    try {
      writeJsonAtomicSync(this.configPath, this.config, { mode: 0o600 });
    } catch (_error) {
      // Ignore
    }
  }

  private loadHistory(): void {
    if (!this.config.trackHistory) return;

    try {
      const saved = readJsonAtomicSync<Array<{ timestamp: string | Date; inputTokens: number; outputTokens: number; model: string; cost: number }> | null>(this.historyPath, null, {
        mode: 0o600,
        isValid: (value): value is Array<{ timestamp: string | Date; inputTokens: number; outputTokens: number; model: string; cost: number }> => Array.isArray(value),
      });
      if (saved) {
        this.history = saved.map((u: { timestamp: string | Date; inputTokens: number; outputTokens: number; model: string; cost: number }) => ({
          ...u,
          timestamp: new Date(u.timestamp),
        }));

        // Prune old history
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - this.config.historyDays);
        this.history = this.history.filter((u) => u.timestamp >= cutoff);
      }
    } catch (_error) {
      this.history = [];
    }
  }

  /**
   * Append what this instance recorded to cost-history.json. The file is shared
   * by every process of the profile (CLI runs, daemon, server), so it is read
   * back under a lock and never replaced by this instance's own view.
   */
  private saveHistory(replace = false): void {
    if (!this.config.trackHistory) return;

    for (let attempt = 1; ; attempt++) {
      try {
        withFileLockSync(
          this.historyPath,
          () => {
            const saved = replace
              ? null
              : readJsonAtomicSync<TokenUsage[] | null>(this.historyPath, null, {
                mode: 0o600,
                isValid: (value): value is TokenUsage[] => Array.isArray(value),
              });
            const cutoff = new Date();
            cutoff.setDate(cutoff.getDate() - this.config.historyDays);
            const rows = [...(saved ?? []), ...this.unsavedHistory]
              .filter((u) => new Date(u.timestamp) >= cutoff);
            writeJsonAtomicSync(this.historyPath, rows, { mode: 0o600 });
            this.unsavedHistory = [];
          },
          HISTORY_LOCK_BUSY,
        );
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === HISTORY_LOCK_BUSY && attempt < HISTORY_LOCK_ATTEMPTS) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HISTORY_LOCK_RETRY_MS);
          continue;
        }
        // Kept in `unsavedHistory`: the next recorded request tries again.
        logger.warn('Cost history not saved', { path: this.historyPath, error: message });
        return;
      }
    }
  }

  /**
   * Determine billing type for a model
   */
  private determineBillingType(model: string): ExtendedCostInfo['billing'] {
    if (this.billingContext) {
      return this.billingContext.subscription ? 'subscription' : this.billingContext.local ? 'local' : 'pay-per-use';
    }
    return isChatGptSubscriptionModel(model) ? 'subscription' : isLocalNoCostModel(model) ? 'local' : 'pay-per-use';
  }

  private determinePricingStatus(model: string): ExtendedCostInfo['pricing'] {
    const billing = this.determineBillingType(model);
    if (billing !== 'pay-per-use') return billing;
    return hasModelPricing(model) ? 'known' : 'unknown';
  }

  /**
   * Calculate cost for token usage.
   *
   * Returns 0 for ChatGPT subscription auth (`gpt-5.2`, `gpt-5.5*`, `gpt-5*-codex`,
   * etc. served via `chatgpt.com/backend-api/codex`) — those calls are
   * billed against the user's flat-fee ChatGPT Plus/Pro plan, NOT a
   * per-token API platform balance. Reporting a fictitious USD cost is
   * misleading and shows up in dashboards as "spend" that doesn't exist.
   *
   * When providerUsage is provided (provider-reported tokens), it takes precedence
   * over local estimates. This ensures accuracy when the provider returns usage
   * in the SSE stream (OpenAI-compatible APIs with include_usage option).
   * inputTokens includes cachedTokens. Cache reads use the explicit model rate,
   * or the historical estimate of 50% of the input rate when no rate is known.
   * Local cache estimates are ignored when providerUsage supplies the totals.
   * The long-context tier uses this request's full effective input, cache included.
   * A local-runtime slug (`llama…`, `ollama/…`) also returns 0 when the
   * request is local or no provider context is known: that is a known tariff,
   * not a forfait. A priced model reached through a loopback URL keeps its
   * table price, so a session cost limit still stops the loop.
   * Provider-reported tokens take precedence over the local estimate. A finite
   * `reportedCostUsd` (OpenRouter `usage.cost`) wins over the price table,
   * except on a flat-fee subscription or a local runtime, which stay at 0.
   * Without an invoice, cached prompt tokens are charged at half.
   */
  calculateCost(
    inputTokens: number,
    outputTokens: number,
    model: string,
    cachedTokens = 0,
    providerUsage?: ProviderCostUsage,
    context?: CostBillingContext,
  ): number {
    return this.calculateCostExtended(inputTokens, outputTokens, model, cachedTokens, providerUsage, context).total;
  }

  /**
   * Calculate cost with extended metadata about the calculation.
   * This provides transparency about whether the cost is based on provider
   * usage or local estimates, and the pricing/billing status.
   */
  calculateCostExtended(
    inputTokens: number,
    outputTokens: number,
    model: string,
    cachedTokens = 0,
    providerUsage?: ProviderCostUsage,
    context?: CostBillingContext,
  ): ExtendedCostInfo {
    const effectiveContext = context ?? (this.billingContext ? {
      localTarget: this.billingContext.local,
      subscriptionAuth: this.billingContext.subscription,
    } : undefined);
    return quoteTurnCost(inputTokens, outputTokens, model, cachedTokens, providerUsage, effectiveContext);
  }

  /** Models billed per token this session whose price nobody gives. */
  modelsWithoutPrice(): string[] {
    return [...new Set(this.sessionUsage.filter(usage => usage.pricing === 'unknown').map(usage => usage.model))];
  }

  /**
   * Record token usage
   */
  recordUsage(inputTokens: number, outputTokens: number, model: string, usageOrContext?: ProviderCostUsage | CostBillingContext, reportedUsage?: ProviderCostUsage): TokenUsage {
    const providerUsage = usageOrContext && 'promptTokens' in usageOrContext ? usageOrContext : reportedUsage;
    const context = usageOrContext && !('promptTokens' in usageOrContext) ? usageOrContext : undefined;
    const details = this.calculateCostExtended(inputTokens, outputTokens, model, 0, providerUsage, context);
    const cost = details.total;
    inputTokens = providerUsage?.promptTokens ?? inputTokens;
    outputTokens = details.outputTokens;
    const usage: TokenUsage = {
      ...(providerUsage?.role ? { role: providerUsage.role } : {}),
      inputTokens,
      outputTokens,
      model,
      timestamp: new Date(),
      cost,
      estimated: details.estimated,
      pricing: details.pricing,
      billing: details.billing,
    };

    // No dispatch and no provider invoice: nothing belongs in either ledger.
    if (!providerUsage && inputTokens === 0 && outputTokens === 0) return usage;
    this.sessionUsage.push(usage);
    const MAX_SESSION_USAGE = 1000;
    if (this.sessionUsage.length > MAX_SESSION_USAGE) {
      const pruned = this.sessionUsage.splice(0, this.sessionUsage.length - MAX_SESSION_USAGE);
      const prunedCost = pruned.reduce((sum, u) => sum + u.cost, 0);
      const prunedIn = pruned.reduce((sum, u) => sum + u.inputTokens, 0);
      const prunedOut = pruned.reduce((sum, u) => sum + u.outputTokens, 0);
      const prunedTimestamp = pruned[0]?.timestamp ?? new Date();
      this.sessionUsage.unshift({
        inputTokens: prunedIn, outputTokens: prunedOut,
        model: 'aggregated', timestamp: prunedTimestamp, cost: prunedCost,
      });
    }
    this.history.push(usage);

    // Store in SQLite if enabled
    if (this.dbRepository) {
      const isoNow = new Date().toISOString();
      const today = isoNow.split('T')[0] ?? isoNow;
      this.dbRepository.recordAnalytics({
        date: today,
        model,
        tokens_in: inputTokens,
        tokens_out: outputTokens,
        cost,
        requests: 1,
        tool_calls: 0,
        errors: 0,
        avg_response_time_ms: 0,
        cache_hit_rate: 0,
        session_count: 0,
      });
    }

    // Check budget alerts
    this.checkBudgetAlerts();

    // Every request: a headless run records once and exits. The JSON ledger is
    // what getReport() reads back, with or without the SQLite analytics.
    if (this.config.trackHistory) {
      this.unsavedHistory.push(usage);
      this.saveHistory();
    }

    this.emit("usage:recorded", usage);

    return usage;
  }

  /**
   * Check and emit budget alerts
   */
  private checkBudgetAlerts(): void {
    const now = Date.now();
    if (now - this._lastBudgetAlertTime < 30_000) {
      return; // Rate limit: at most one alert per 30 seconds
    }

    const report = this.getReport();

    if (this.config.budgetLimit) {
      const percentage = report.monthlyCost / this.config.budgetLimit;

      if (percentage >= 1) {
        this.emit("budget:exceeded", {
          limit: this.config.budgetLimit,
          current: report.monthlyCost,
        });
        this._lastBudgetAlertTime = now;
      } else if (this.config.alertThreshold && percentage >= this.config.alertThreshold) {
        this.emit("budget:warning", {
          limit: this.config.budgetLimit,
          current: report.monthlyCost,
          percentage: percentage * 100,
        });
        this._lastBudgetAlertTime = now;
      }
    }

    if (this.config.dailyLimit && report.dailyCost >= this.config.dailyLimit) {
      this.emit("daily-limit:exceeded", {
        limit: this.config.dailyLimit,
        current: report.dailyCost,
      });
      this._lastBudgetAlertTime = now;
    }
  }

  /** Session-scoped usage rows recorded since construction. */
  getSessionUsage(): readonly TokenUsage[] {
    return this.sessionUsage;
  }

  /**
   * Get cost report
   */
  getReport(): CostReport {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(dayStart);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const sessionCost = this.sessionUsage.reduce((sum, u) => sum + u.cost, 0);
    const sessionTokens = {
      input: this.sessionUsage.reduce((sum, u) => sum + u.inputTokens, 0),
      output: this.sessionUsage.reduce((sum, u) => sum + u.outputTokens, 0),
    };

    const dailyCost = this.history
      .filter((u) => u.timestamp >= dayStart)
      .reduce((sum, u) => sum + u.cost, 0);

    const weeklyCost = this.history
      .filter((u) => u.timestamp >= weekStart)
      .reduce((sum, u) => sum + u.cost, 0);

    const monthlyCost = this.history
      .filter((u) => u.timestamp >= monthStart)
      .reduce((sum, u) => sum + u.cost, 0);

    const totalCost = this.history.reduce((sum, u) => sum + u.cost, 0);

    // Model breakdown
    const modelBreakdown: Record<string, { cost: number; calls: number }> = {};
    for (const usage of this.history) {
      let entry = modelBreakdown[usage.model];
      if (!entry) {
        entry = { cost: 0, calls: 0 };
        modelBreakdown[usage.model] = entry;
      }
      entry.cost += usage.cost;
      entry.calls += 1;
    }

    return {
      sessionCost,
      dailyCost,
      weeklyCost,
      monthlyCost,
      totalCost,
      sessionTokens,
      modelBreakdown,
      recentUsage: this.sessionUsage.slice(-10),
      budgetLimit: this.config.budgetLimit,
      dailyLimit: this.config.dailyLimit,
    };
  }

  /**
   * Set budget limit
   */
  setBudgetLimit(limit: number): void {
    this.config.budgetLimit = limit;
    this.saveConfig();
  }

  /**
   * Set daily limit
   */
  setDailyLimit(limit: number): void {
    this.config.dailyLimit = limit;
    this.saveConfig();
  }

  /**
   * Reset session tracking
   */
  resetSession(): void {
    this.sessionUsage = [];
    this.sessionStart = new Date();
  }

  /**
   * Clear all history
   */
  clearHistory(): void {
    this.history = [];
    this.unsavedHistory = [];
    this.saveHistory(true);
  }

  /**
   * Export history to CSV
   */
  exportToCsv(): string {
    let csv = "timestamp,model,input_tokens,output_tokens,cost\n";

    for (const usage of this.history) {
      csv += `${usage.timestamp.toISOString()},${usage.model},${usage.inputTokens},${usage.outputTokens},${usage.cost.toFixed(6)}\n`;
    }

    return csv;
  }

  /**
   * Format cost dashboard
   */
  formatDashboard(): string {
    const report = this.getReport();

    let output = `\n💰 Cost Tracking Dashboard\n${"═".repeat(50)}\n\n`;

    // Session stats
    output += `📊 Current Session\n`;
    const unpriced = this.modelsWithoutPrice();
    output += unpriced.length > 0
      ? `   Cost: unknown (no price for ${unpriced.join(', ')}); $${report.sessionCost.toFixed(4)} is counted against the limit\n`
      : `   Cost: $${report.sessionCost.toFixed(4)}\n`;
    output += `   Tokens: ${report.sessionTokens.input.toLocaleString()} in / ${report.sessionTokens.output.toLocaleString()} out\n`;
    output += `   Started: ${this.sessionStart.toLocaleString()}\n\n`;

    // Period costs
    output += `📅 Period Costs\n`;
    output += `   Today:    $${report.dailyCost.toFixed(4)}\n`;
    output += `   Week:     $${report.weeklyCost.toFixed(4)}\n`;
    output += `   Month:    $${report.monthlyCost.toFixed(4)}\n`;
    output += `   All Time: $${report.totalCost.toFixed(4)}\n\n`;

    // Budget status
    if (this.config.budgetLimit) {
      const percentage = (report.monthlyCost / this.config.budgetLimit) * 100;
      const bar = this.createProgressBar(percentage, 20);
      output += `🎯 Budget\n`;
      output += `   ${bar} ${percentage.toFixed(1)}%\n`;
      output += `   $${report.monthlyCost.toFixed(2)} / $${this.config.budgetLimit.toFixed(2)}\n\n`;
    }

    if (this.config.dailyLimit) {
      const percentage = (report.dailyCost / this.config.dailyLimit) * 100;
      output += `📆 Daily Limit: $${report.dailyCost.toFixed(2)} / $${this.config.dailyLimit.toFixed(2)} (${percentage.toFixed(1)}%)\n\n`;
    }

    // Model breakdown
    if (Object.keys(report.modelBreakdown).length > 0) {
      output += `🤖 Model Breakdown\n`;
      const sorted = Object.entries(report.modelBreakdown)
        .sort((a, b) => b[1].cost - a[1].cost);

      for (const [model, stats] of sorted) {
        output += `   ${model}: $${stats.cost.toFixed(4)} (${stats.calls} calls)\n`;
      }
      output += `\n`;
    }

    // Recent usage
    if (report.recentUsage.length > 0) {
      output += `📝 Recent Usage\n`;
      for (const usage of report.recentUsage.slice(-5)) {
        output += `   ${usage.timestamp.toLocaleTimeString()} | ${usage.model} | $${usage.cost.toFixed(4)}\n`;
      }
    }

    output += `\n${"═".repeat(50)}\n`;
    output += `💡 Commands: /cost, /cost budget <amount>, /cost export\n`;

    return output;
  }

  private createProgressBar(percentage: number, width: number): string {
    const filled = Math.min(Math.round((percentage / 100) * width), width);
    const empty = width - filled;
    const color = percentage >= 100 ? "🔴" : percentage >= 80 ? "🟡" : "🟢";
    return `${color} [${"█".repeat(filled)}${"░".repeat(empty)}]`;
  }

  /**
   * Dispose and cleanup resources
   */
  dispose(): void {
    this.sessionUsage = [];
    this.removeAllListeners();
  }
}

// Export helper functions for external use (e.g., cost display)
export { isChatGptSubscriptionModel, isLocalNoCostModel, MODEL_PRICING };

// Singleton instance
let costTrackerInstance: CostTracker | null = null;

export function getCostTracker(config?: Partial<CostConfig>): CostTracker {
  if (!costTrackerInstance) {
    costTrackerInstance = new CostTracker(config);
  }
  return costTrackerInstance;
}
