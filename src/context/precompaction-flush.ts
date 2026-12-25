/**
 * Pre-compaction Memory Flush — Enterprise-grade NO_REPLY pattern
 *
 * Before the context manager compacts (summarises/drops) old messages,
 * this module runs a silent background LLM turn that asks the model to
 * extract and save important facts to MEMORY.md.
 *
 * The `NO_REPLY` sentinel at the start of the response suppresses
 * user-facing delivery, preventing notification spam. Only the extracted
 * facts are written to disk; the LLM output is never shown to the user.
 *
 * This prevents the information loss that normally occurs when old turns
 * are summarised away or dropped from the context window.
 *
 * Ref: Native Engine session management compaction docs
 * https://docs.Native Engine.ai/reference/session-management-compaction
 */

import * as fs from 'fs';
import * as path from 'path';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import { logger } from '../utils/logger.js';

// ============================================================================
// Types
// ============================================================================

export interface FlushMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface FlushResult {
  /** Whether any facts were extracted and saved */
  flushed: boolean;
  /** Number of fact lines saved */
  factsCount: number;
  /** Path written to (or null if nothing written) */
  writtenTo: string | null;
  /** Whether the LLM returned NO_REPLY sentinel */
  suppressed: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const NO_REPLY_SENTINEL = 'NO_REPLY';
const FACT_MAX_CHARS = 120;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const DECISION_OPEN = /^ {0,3}<decision(?:\s|>)/i;
const DECISION_CLOSE = /<\/decision>/i;
const HTML_BLOCK_OPEN = /^ {0,3}<(pre|script|style|textarea|code|div|table|blockquote|section|details)(?:[ \t]|>)/i;
const FACT_LINE = /^ {0,3}<fact(?=[ \t])[ \t]+([^<>]*?)\/>[ \t]*$/;
const FACT_ATTRIBUTE = /([a-z]+)="([^"]*)"(?:[ \t]+|$)/y;

/** Separate the supported output forms before any memory store sees the reply. */
function classifyLines(lines: string[]): Array<{ text: string; decision: boolean }> {
  const prose: Array<{ text: string; decision: boolean }> = [];
  let fence: string | undefined;
  let htmlEnd: RegExp | undefined;
  let inDecision = false;
  for (const text of lines) {
    if (fence) {
      const marker = FENCE_CLOSE.exec(text)?.[1];
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (htmlEnd) {
      if (htmlEnd.test(text)) htmlEnd = undefined;
      continue;
    }
    // Keep the original first line's indentation. Inside a decision, the
    // structured prompt allows the inner tags to be indented.
    if (!inDecision && /^(?: {4}| {0,3}\t)/.test(text)) continue;
    const comment = text.indexOf('<!--');
    if (comment >= 0) {
      if (!text.includes('-->', comment + 4)) htmlEnd = /-->/;
      continue;
    }
    if (!inDecision) {
      const html = HTML_BLOCK_OPEN.exec(text)?.[1];
      if (html) {
        const close = new RegExp(`</${html}[ \\t]*>`, 'i');
        if (!close.test(text)) htmlEnd = close;
        continue;
      }
      const open = FENCE_OPEN.exec(text);
      const marker = open?.[1];
      if (marker && !(marker[0] === '`' && open?.[2]?.includes('`'))) {
        fence = marker;
        continue;
      }
    }
    const decision: boolean = inDecision || DECISION_OPEN.test(text);
    inDecision = decision && !DECISION_CLOSE.test(text);
    prose.push({ text, decision });
  }
  return prose;
}

function parseStructuredFact(text: string) {
  const attributes = FACT_LINE.exec(text)?.[1]?.trimEnd();
  if (!attributes) return null;
  const values = new Map<string, string>();
  const pattern = new RegExp(FACT_ATTRIBUTE);
  while (pattern.lastIndex < attributes.length) {
    const match = pattern.exec(attributes);
    if (!match?.[1] || match[2] === undefined || values.has(match[1])) return null;
    values.set(match[1], match[2].trim());
  }
  const subject = values.get('subject');
  const predicate = values.get('predicate');
  const object = values.get('object');
  const category = values.get('category');
  if (values.size !== 4 || !subject || !predicate || !object || !category ||
      subject.length > 80 || /[|#]/.test(subject) || object.length > FACT_MAX_CHARS) return null;
  return { subject, predicate, object, category };
}

const FLUSH_SYSTEM_PROMPT_BASE = `You are a memory archivist. Your ONLY job is to extract
important, durable facts from a conversation that is about to be compressed.

OUTPUT FORMAT:
- Start with exactly "${NO_REPLY_SENTINEL}" on the first line if there is nothing worth saving.
- Otherwise output a compact Markdown bullet list of facts to remember. Each bullet should be
  a self-contained statement under 120 chars. No meta-commentary. No repetition.

SAVE if: decisions made, user preferences stated, key file paths, API contracts,
architectural choices, project goals, error patterns discovered, credentials
configuration (NOT the secret values), important URLs.

SKIP if: small talk, debugging tangents, transient data, already-known facts.`;

// ============================================================================
// PrecompactionFlusher
// ============================================================================

export class PrecompactionFlusher {
  /**
   * Build the full flush system prompt, including decision extraction
   * instructions when the DecisionMemory module is available.
   */
  private async buildFlushPrompt(withStructuredFacts: boolean): Promise<string> {
    let prompt = FLUSH_SYSTEM_PROMPT_BASE;
    try {
      const { getDecisionMemory } = await import('../memory/decision-memory.js');
      const decisionMemory = getDecisionMemory();
      prompt += '\n\n' + decisionMemory.getDecisionPromptEnhancement();
    } catch {
      // Decision extraction is optional.
    }
    if (withStructuredFacts) {
      const { FACT_PREDICATES, FACT_CATEGORIES } = await import('../memory/ckg-fact-reconciliation.js');
      prompt += `\n\nOptional structured facts, one per line outside any code or HTML block:
<fact subject="..." predicate="..." object="..." category="..."/>
Separate the four attributes with spaces. Subject: at most 80 chars, without | or #. Object: at most ${FACT_MAX_CHARS} chars.
Predicates: ${FACT_PREDICATES.join(', ')}.
Categories: ${FACT_CATEGORIES.join(', ')}.`;
    }
    return prompt;
  }

  /** Run a silent flush before context compaction. */
  async flush(
    messages: FlushMessage[],
    /** Simple chat function: (messages) → string */
    chatFn: (msgs: FlushMessage[]) => Promise<string>,
    workDir: string = process.cwd()
  ): Promise<FlushResult> {
    if (messages.length < 4) {
      // Not enough history to bother flushing
      return { flushed: false, factsCount: 0, writtenTo: null, suppressed: false };
    }

    // Build a compact snapshot of the conversation to flush
    const snapshot = this.buildSnapshot(messages);

    const withStructuredFacts = /^(?:1|true|yes|on)$/i.test(process.env.CODEBUDDY_FLUSH_CKG_FACTS?.trim() ?? '');
    const systemPrompt = await this.buildFlushPrompt(withStructuredFacts);

    const flushMessages: FlushMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Conversation to analyse:\n\n${snapshot}` },
    ];

    let response: string;
    try {
      let local: string | null = null;
      if (process.env.CODEBUDDY_LOCAL_SUBTASKS === 'true') {
        const { tryLocalSubtask } = await import('../providers/local-subtasks.js');
        local = await tryLocalSubtask([
          { role: 'system', content: systemPrompt + '\nRecord only facts explicitly stated in the conversation, in the user’s language. Omit unsupported decisions, alternatives and rationales. Never quote these instructions.' },
          flushMessages[1]!,
        ]);
      }
      response = local ?? await chatFn(flushMessages);
    } catch (err) {
      logger.debug('PrecompactionFlusher: LLM call failed', { err });
      return { flushed: false, factsCount: 0, writtenTo: null, suppressed: false };
    }

    const lines = response.split(/\r\n|\n|\r/);
    const first = lines.find(line => line.trim());
    if (!first || /^ {0,3}NO_REPLY\b/.test(first)) {
      return { flushed: false, factsCount: 0, writtenTo: null, suppressed: true };
    }

    const prose = classifyLines(lines);
    const decisions = prose.filter(line => line.decision);
    if (decisions.length) {
      await this.extractAndPersistDecisions(decisions.map(line => line.text).join('\n'));
    }
    const plain = prose.filter(line => !line.decision).map(line => line.text);
    if (withStructuredFacts) await this.persistStructuredFacts(plain);

    const facts = plain.filter(text => /^ {0,3}[-*+][ \t]+\S/.test(text) &&
      !/^[\s*_+-]+$/.test(text) && !/<fact\b/i.test(text) && text.trim().length <= FACT_MAX_CHARS);
    const writtenTo = facts.length ? await this.saveFacts(facts.join('\n'), workDir) : null;
    return { flushed: writtenTo !== null, factsCount: writtenTo ? facts.length : 0, writtenTo, suppressed: false };
  }

  private async persistStructuredFacts(lines: string[]): Promise<void> {
    const facts = lines.map(parseStructuredFact).filter(fact => fact !== null);
    if (facts.length === 0) return;
    try {
      const { isKnownPredicate, isKnownCategory, normalizeFactPart } = await import('../memory/ckg-fact-reconciliation.js');
      const { getCollectiveKnowledgeGraph } = await import('../memory/collective-knowledge-graph.js');
      const graph = getCollectiveKnowledgeGraph();
      for (const fact of facts) {
        if (!isKnownPredicate(normalizeFactPart(fact.predicate)) ||
            !isKnownCategory(normalizeFactPart(fact.category))) continue;
        graph.rememberFact({ ...fact, source: 'precompaction-flush' });
      }
    } catch (error) {
      logger.debug('PrecompactionFlusher: could not persist structured facts', { error });
    }
  }

  /**
   * Extract decision blocks from the LLM response and persist them.
   * Errors are swallowed to avoid disrupting the flush flow.
   */
  private async extractAndPersistDecisions(response: string): Promise<void> {
    try {
      const { getDecisionMemory } = await import('../memory/decision-memory.js');
      const decisionMemory = getDecisionMemory();
      const { decisions } = decisionMemory.extractDecisions(response);
      if (decisions.length > 0) {
        await decisionMemory.persistDecisions(decisions);
        logger.debug('PrecompactionFlusher: persisted decisions', { count: decisions.length });
      }
    } catch (err) {
      logger.debug('PrecompactionFlusher: decision extraction failed', { err });
    }
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private buildSnapshot(messages: FlushMessage[]): string {
    // Take last 60 messages at most, stripping tool call internals
    const slice = messages.slice(-60);
    return slice
      .filter(m => m.role !== 'system')
      .map(m => {
        const prefix = m.role === 'user' ? 'User' : 'Assistant';
        const body = typeof m.content === 'string'
          ? m.content.slice(0, 800)
          : '[non-text content]';
        return `**${prefix}:** ${body}`;
      })
      .join('\n\n---\n\n');
  }

  private async saveFacts(content: string, workDir: string): Promise<string | null> {
    const memoryPath = path.join(workDir, 'MEMORY.md');
    const datestamp = new Date().toISOString().split('T')[0];
    const header = `\n\n## Facts extracted ${datestamp} (pre-compaction flush)\n\n`;
    const block = header + content + '\n';

    try {
      fs.appendFileSync(memoryPath, block, 'utf-8');
      logger.debug('PrecompactionFlusher: facts saved', { memoryPath });
      return memoryPath;
    } catch (_err) {
      // Try global fallback
      const globalPath = getCodeBuddyProfilePath('MEMORY.md');
      try {
        fs.mkdirSync(path.dirname(globalPath), { recursive: true });
        fs.appendFileSync(globalPath, block, 'utf-8');
        return globalPath;
      } catch {
        logger.warn('PrecompactionFlusher: could not write facts to any location');
        return null;
      }
    }
  }
}

// ============================================================================
// Singleton
// ============================================================================

let _instance: PrecompactionFlusher | null = null;

export function getPrecompactionFlusher(): PrecompactionFlusher {
  if (!_instance) _instance = new PrecompactionFlusher();
  return _instance;
}
