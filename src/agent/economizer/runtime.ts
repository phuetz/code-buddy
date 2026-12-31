/** Repository evidence controller, inspired by TokenEconomizer (Apache-2.0); see NOTICE. */
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { logger } from '../../utils/logger.js';
import type { CodeBuddyTool } from '../../codebuddy/tools.js';
import type { ToolResult } from '../../types/index.js';
import { LessonsTracker, lessonFormatProblem } from '../lessons-tracker.js';
import { scanForSecrets } from '../../fleet/privacy-lint.js';
import { scrubSecrets } from '../../security/secret-scrubber.js';
import { loadEconomizerConfig, economizerEnabled, type EconomizerConfig } from './config.js';
import { retirementMask } from '../lesson-retirement-state.js';
import { readState, updateState, repositoryStateDirectory, type EconomizerState } from './store.js';

export type Judge = (digest: string) => Promise<{ stuck: boolean; confidence: number; redirect: string } | null>;
export function newEconomizerSession(): string { return randomUUID(); }

export class EconomizerTurn {
  review?: Awaited<ReturnType<typeof import('../lesson-retirement.js').openLessonRetirement>>;
  readonly config: EconomizerConfig;
  readonly directory: string;
  private readonly before: EconomizerState;
  private readonly shown = new Set<string>();
  private readonly used = new Set<string>();
  private readonly commands: Array<{ command: string; success: boolean }> = [];
  private readonly notices: string[] = [];
  private readonly observations: Array<{ tool: string; argumentsHash: string; resultHash: string; success: boolean }> = [];
  private readonly delta = { schemasRemoved: 0, schemaCharsRemoved: 0, factsInjected: 0, redirects: 0, auxiliaryCalls: 0, auxiliaryUsd: 0, mainUsd: 0, unpricedCalls: 0, judgeUsd: 0, analysisUsd: 0 };
  private judged = false;
  private mainCalls = 0;
  private mainUnpriced = false;
  private finished = false;
  private pruneAnnounced = false;
  private readonly flags = {
    tools: process.env.CODEBUDDY_ECONOMIZER_TOOLS === 'true',
    facts: process.env.CODEBUDDY_ECONOMIZER_FACTS === 'true',
    judge: process.env.CODEBUDDY_ECONOMIZER_JUDGE === 'true',
    cost: process.env.CODEBUDDY_ECONOMIZER_COST === 'true',
  };

  constructor(private readonly cwd: string, private readonly session: string, private readonly onAuxiliaryCost?: (usd: number) => void) {
    this.config = loadEconomizerConfig();
    this.directory = repositoryStateDirectory(cwd);
    this.before = readState(this.directory, this.config);
  }

  filterTools(tools: CodeBuddyTool[], protectedNames: Iterable<string> = []): CodeBuddyTool[] {
    if (!this.flags.tools) return tools;
    const protectedSet = new Set([...this.config.coreTools, ...protectedNames]);
    const selected = tools.filter(tool => {
      const name = tool.function.name;
      this.shown.add(name);
      const history = Object.hasOwn(this.before.tools, name) ? this.before.tools[name] : undefined;
      if (protectedSet.has(name) || !history || history.used || this.used.has(name)) return true;
      const evidence = history.evidence.filter(row => row.session !== this.session);
      return !(evidence.length >= this.config.pruneSessions ||
        (evidence.length >= this.config.pruneMinSessions && evidence.reduce((sum, row) => sum + row.prompts, 0) >= this.config.prunePrompts));
    });
    if (selected.length === tools.length) return tools;
    this.delta.schemasRemoved += tools.length - selected.length;
    this.delta.schemaCharsRemoved += JSON.stringify(tools).length - JSON.stringify(selected).length;
    if (!this.pruneAnnounced) {
      this.pruneAnnounced = true;
      this.notices.push(`Économiseur : ${tools.length - selected.length} outils historiques élagués ; tool_search ou buddy tools restore pour les retrouver.`);
    }
    return selected;
  }

  private tracker(): LessonsTracker {
    const file = join(this.directory, 'lessons.md');
    if (existsSync(file) && statSync(file).size > this.config.maxStateBytes) throw new Error('Economizer lessons exceed read bound');
    return new LessonsTracker(this.directory, { projectPath: join(this.directory, 'lessons.md'), globalPath: join(this.directory, 'global-unused.md') });
  }

  initialContext(): string | null {
    if (!this.flags.facts) return null;
    try {
      const tracker = this.tracker();
      const active = new Set(this.before.facts.filter(f => !f.retired && f.confirmations.length >= this.config.confirmations).map(f => f.lessonId));
      // Evidence is authoritative even if a previous process died between the two atomic files.
      const include = this.review || process.env.CODEBUDDY_LESSON_RETIREMENT_REVIEW === 'true'
        ? retirementMask(this.cwd, 'economizer') : undefined;
      const lines = tracker.list().filter(item => active.has(item.id) && this.safe(item.content) && (!include || include(item))).map(item => `- ${item.content}`);
      if (!lines.length) return null;
      this.delta.factsInjected += lines.length;
      this.notices.push(`Économiseur : ${lines.length} micro-savoirs confirmés du dépôt ajoutés.`);
      return `<lessons_context>\n${lines.join('\n').slice(0, this.config.maxContextChars)}\n</lessons_context>`;
    } catch { return null; }
  }

  private safe(text: string): boolean {
    return text.length <= this.config.maxFactChars && !lessonFormatProblem(text) &&
      !/[<>\r\n]/.test(text) && scrubSecrets(text) === text && !scanForSecrets(text).hasSecrets;
  }

  observe(name: string, argumentsJson: string, result: Pick<ToolResult, 'success' | 'output' | 'error'>): void {
    this.used.add(name);
    if (this.flags.judge) {
      const hash = (text: string) => createHash('sha256').update(text).digest('hex');
      this.observations.push({ tool: name, argumentsHash: hash(argumentsJson), resultHash: hash(result.output ?? result.error ?? ''), success: result.success });
      if (this.observations.length > this.config.maxSessions) this.observations.shift();
    }
    if (!this.flags.facts && !this.flags.judge) return;
    if (!['bash', 'shell_exec'].includes(name)) return;
    try {
      const args = JSON.parse(argumentsJson) as { command?: unknown };
      if (typeof args.command === 'string' && this.safe(args.command)) {
        this.commands.push({ command: args.command.trim(), success: result.success });
        if (this.commands.length > this.config.maxSessions) this.commands.shift();
      }
    } catch { /* malformed tool args never affect execution */ }
  }

  async redirect(judge: Judge): Promise<string | null> {
    if (!this.flags.judge || this.judged) return null;
    this.judged = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const digest = JSON.stringify({ commands: this.commands, observations: this.observations }).slice(-this.config.maxDigestChars);
      const verdict = await Promise.race([
        judge(digest),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), this.config.auxiliaryTimeoutMs); }),
      ]);
      if (!verdict?.stuck || !Number.isFinite(verdict.confidence) || verdict.confidence < this.config.judgeConfidence || verdict.confidence > 1 || !this.safe(verdict.redirect)) return null;
      this.delta.redirects++;
      return `Essaie une autre approche : ${verdict.redirect}`;
    } catch { return null; }
    finally { if (timer) clearTimeout(timer); }
  }

  recordMain(costUsd: number | undefined): void {
    if (!this.flags.cost) return;
    this.mainCalls++;
    if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) this.mainUnpriced = true;
    if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) this.delta.unpricedCalls++;
    else this.delta.mainUsd += costUsd;
  }

  mainCost(): number | undefined {
    return this.flags.cost && this.mainCalls > 0 && !this.mainUnpriced ? this.delta.mainUsd : undefined;
  }

  recordAuxiliary(costUsd: number | undefined, mechanism: 'judge' | 'analysis' = 'judge'): void {
    this.delta.auxiliaryCalls++;
    if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) this.delta.unpricedCalls++;
    else {
      this.delta.auxiliaryUsd += costUsd;
      this.delta[mechanism === 'judge' ? 'judgeUsd' : 'analysisUsd'] += costUsd;
      try { this.onAuxiliaryCost?.(costUsd); } catch { /* optional accounting */ }
    }
  }

  takeNotices(): string[] { return this.notices.splice(0); }

  async finish(analyze?: (digest: string) => Promise<Array<{ failed: string; working: string }>>): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    try {
      const tracker = this.flags.facts ? this.tracker() : undefined;
      const snapshot = readState(this.directory, this.config);
      const newSession = !snapshot.sessions.includes(this.session);
      const shouldAnalyze = this.flags.facts && process.env.CODEBUDDY_ECONOMIZER_ANALYSIS === 'true' && analyze &&
        newSession && (snapshot.sessions.length + 1) % this.config.analysisEverySessions === 0;
      let proposals: Array<{ failed: string; working: string }> = [];
      if (shouldAnalyze) {
        try {
          const digest = JSON.stringify([...snapshot.recent, { session: this.session, commands: this.commands }]).slice(-this.config.maxDigestChars);
          logger.info('Économiseur : analyse des observations récentes du dépôt.');
          proposals = (await analyze(digest)).filter(rule => this.safe(rule.failed) && this.safe(rule.working) &&
            /^[a-zA-Z0-9_ ./:-]+$/.test(rule.failed + rule.working)).slice(0, this.config.maxFacts);
        } catch { /* optional analysis never blocks session completion */ }
      }
      const applied = updateState(this.directory, this.config, state => {
        if (!state.sessions.includes(this.session)) state.sessions.push(this.session);
        if (this.flags.tools) {
          for (const name of new Set([...this.shown, ...this.used])) {
            if (!Object.hasOwn(state.tools, name)) state.tools[name] = { used: false, evidence: [] };
            const tool = state.tools[name]!;
            tool.used ||= this.used.has(name);
            const evidence = tool.evidence.find(row => row.session === this.session);
            if (evidence) evidence.prompts++;
            else tool.evidence.push({ session: this.session, prompts: 1 });
          }
        }
        if (tracker) {
          // Proposals are only candidates: the current LLM analysis never confirms its own claims.
          this.learnFacts(state, tracker);
          for (const proposal of proposals) {
            if (!state.proposals.some(p => p.failed === proposal.failed && p.working === proposal.working)) state.proposals.push(proposal);
          }
          if (shouldAnalyze) state.lastAnalysisSession = this.session;
          const existing = state.recent.find(row => row.session === this.session);
          if (existing) existing.commands = [...existing.commands, ...this.commands].slice(-this.config.maxSessions);
          else state.recent.push({ session: this.session, commands: this.commands });
        }
        for (const key of Object.keys(this.delta) as Array<keyof typeof this.delta>) state.metrics[key] += this.delta[key];
      });
      if (applied && tracker) await tracker.whenWritesComplete();
    } catch { /* evidence is optional, task completion is not */ }
  }

  private learnFacts(state: EconomizerState, tracker: LessonsTracker): void {
    const matches = (command: string, prefix: string): boolean => command === prefix || command.startsWith(`${prefix} `);
    for (const rule of [...this.config.commandAlternatives, ...state.proposals]) {
      const workingFailed = this.commands.some(c => matches(c.command, rule.working) && !c.success);
      const failedWorked = this.commands.some(c => matches(c.command, rule.failed) && c.success);
      let fact = state.facts.find(f => f.failed === rule.failed && f.working === rule.working);
      if (fact && (workingFailed || failedWorked)) {
        if (this.review) {
          const item = fact.lessonId && tracker.get(fact.lessonId);
          if (item && !fact.retired && workingFailed && failedWorked) {
            this.review.contradiction(item, 'economizer', this.session);
          }
          continue;
        }
        if (!fact.retired) logger.info('Économiseur : micro-savoir retiré après contradiction.');
        fact.retired = true;
        if (fact.lessonId) tracker.remove(fact.lessonId);
        continue;
      }
      const workingSucceeded = this.commands.some(c => matches(c.command, rule.working) && c.success);
      const failureIndex = this.commands.findIndex(c => matches(c.command, rule.failed) && !c.success);
      const recovered = failureIndex >= 0 && this.commands.slice(failureIndex + 1).some(c => matches(c.command, rule.working) && c.success);
      if (!workingSucceeded || (!fact && !recovered) || workingFailed || failedWorked || fact?.retired) continue;
      if (!fact) {
        if (state.facts.length >= this.config.maxFacts) continue;
        fact = { ...rule, confirmations: [], retired: false };
        state.facts.push(fact);
      }
      if (!fact.confirmations.includes(this.session)) fact.confirmations.push(this.session);
      fact.confirmations = fact.confirmations.slice(-this.config.confirmations);
      const content = `Dans ce dépôt, utiliser ${rule.working} plutôt que ${rule.failed}.`;
      if (fact.confirmations.length >= this.config.confirmations && !fact.lessonId && this.safe(content)) {
        fact.lessonId = tracker.add('CONTEXT', content, 'self_observed').id;
        logger.info('Économiseur : micro-savoir confirmé après plusieurs sessions.');
      }
    }
  }
}

export function beginEconomizerTurn(cwd: string, session: string, onAuxiliaryCost?: (usd: number) => void): EconomizerTurn | undefined {
  if (!economizerEnabled()) return undefined;
  try { return new EconomizerTurn(cwd, session, onAuxiliaryCost); } catch { return undefined; }
}

export function restoreEconomizerTools(cwd = process.cwd()): boolean {
  try { return updateState(repositoryStateDirectory(cwd), loadEconomizerConfig(), state => { state.tools = {}; }); }
  catch { return false; }
}
export function economizerReport(cwd = process.cwd()): object {
  const state = readState(repositoryStateDirectory(cwd), loadEconomizerConfig());
  return { ...state.metrics, sessions: state.sessions.length, savingsUsd: null,
    note: 'Économies monétaires non attribuables sans A/B ; caractères de schémas évités mesurés avant encodage fournisseur. Coûts USD selon usage fournisseur et table des prix, hors facture vérifiée.' };
}
