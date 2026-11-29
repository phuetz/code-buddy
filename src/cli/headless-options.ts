import { sanitizeModelOutput } from '../utils/output-sanitizer.js';
import { LOOP_GUARD_STOP_PREFIX } from '../agent/execution/loop-guard-stop.js';
import { ARTIFACT_NOT_PRODUCED_PREFIX } from '../agent/execution/artifact-completion.js';
import { getDiagnosticLogPath } from '../utils/log-path.js';
import { getModelToolConfig } from '../config/model-tools.js';

/**
 * Stderr notice for a headless run on a model Code Buddy treats as chat-only
 * (`supportsToolCalls: false`): its tool schemas are dropped, so it can neither
 * read nor edit files and may answer from imagination. Stdout stays unchanged.
 */
export function formatChatOnlyHeadlessWarning(
  model: string | undefined,
  env: Record<string, string | undefined>,
): string | null {
  if (!model || env.GROK_FORCE_TOOLS === 'true') return null;
  if (getModelToolConfig(model).supportsToolCalls !== false) return null;
  return [
    `⚠️  ${model} is chat-only in Code Buddy: tools are disabled for this run, so it cannot read, edit or run anything.`,
    '   Pick a tool-capable model with --model (see `buddy doctor`), or set GROK_FORCE_TOOLS=true to try tools anyway.',
  ].join('\n');
}

export interface HeadlessOutputOptions {
  output?: string;
  outputFormat?: string;
}

export interface EmptyHeadlessResponseInfo {
  provider: string;
  model: string;
  durationMs: number;
}

export interface UnexecutedProseToolCall {
  toolName: string;
  line: string;
}

export function resolveHeadlessOutputFormat(options: HeadlessOutputOptions): string {
  return options.outputFormat || options.output || 'json';
}

export function visibleHeadlessResultText(resultText: string): string {
  return sanitizeModelOutput(resultText ?? '').trim();
}

export function isHeadlessFinalResponseEmpty(resultText: string): boolean {
  const visible = visibleHeadlessResultText(resultText);
  if (visible === '') return true;
  // Only the agent's own report STARTS with the phrase; an answer that
  // quotes it (explaining a log line) is a real answer.
  return /^(?:sorry, i encountered an error:\s*)?(?:réponse vide du fournisseur|empty provider response)/i.test(visible);
}

export function formatEmptyHeadlessResponseError(info: EmptyHeadlessResponseInfo): string {
  const seconds = Math.max(0, Math.round(info.durationMs / 1000));
  const logPath = getDiagnosticLogPath();
  return `The model returned no response; provider=${info.provider} model=${info.model} duration=${seconds}s. Try again, or choose another model with buddy --model <model>. ${logPath ? `Diagnostic log: ${logPath}` : 'Logging is disabled; set LOG_FILE to a file path for diagnostics.'}`;
}

export function resolveHeadlessResultExitCode(resultText: string): number {
  if (isHeadlessFinalResponseEmpty(resultText)) {
    return 1;
  }
  const normalized = resultText.trim().toLowerCase();
  if (normalized.startsWith('sorry, i encountered an error:')) {
    return 1;
  }
  // The guard stopped the turn: the task did not finish.
  if (resultText.trim().startsWith(LOOP_GUARD_STOP_PREFIX)) {
    return 1;
  }
  // The requested file is still missing: the task did not finish.
  const lastLine = resultText.trim().split('\n').pop() ?? '';
  if (lastLine.startsWith(ARTIFACT_NOT_PRODUCED_PREFIX)) {
    return 1;
  }
  return 0;
}

const LINE_CALL_PATTERN = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*\((.*)\)\s*$/;
const XML_TOOL_PATTERNS = [
  /<tool_call\b[^>]*\bname\s*=\s*["']([A-Za-z_][A-Za-z0-9_.-]*)["'][^>]*>/gi,
  /<(?:invoke|function|tool)\b[^>]*\bname\s*=\s*["']([A-Za-z_][A-Za-z0-9_.-]*)["'][^>]*>/gi,
  /<tool_call>\s*([A-Za-z_][A-Za-z0-9_.-]*)\b/gi,
];
const JSON_TOOL_PATTERN = /\{\s*"(?:name|tool)"\s*:\s*"([A-Za-z_][A-Za-z0-9_.-]*)"/g;
const YAML_TOOL_PATTERN = /(?:^|\n)\s*(?:name|tool|tool_name)\s*:\s*["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?/g;
const TOML_TOOL_PATTERN = /(?:^|\n)\s*(?:name|tool|tool_name)\s*=\s*["']([A-Za-z_][A-Za-z0-9_.-]*)["']/g;

const TOOL_CALL_CONTEXT = /\b(?:tool_calls?|tool_use|function_calls?|invoke)\b|(?:^|[\s{,"'])(?:arguments|args|parameters|params|input)["']?\s*[:=]/i;

/**
 * `name:` / `"name":` / `name =` are generic configuration keys (a workflow,
 * a package.json, a Cargo.toml). They only describe a tool call next to a
 * tool-call block or an arguments key.
 */
function hasToolCallContext(text: string, index: number, length: number): boolean {
  return TOOL_CALL_CONTEXT.test(text.slice(Math.max(0, index - 120), index + length + 200));
}

function firstKnownUnexecuted(
  candidates: Iterable<{ toolName: string; line: string }>,
  known: Set<string>,
  executed: Set<string>,
): UnexecutedProseToolCall | null {
  for (const candidate of candidates) {
    if (!known.has(candidate.toolName) || executed.has(candidate.toolName)) continue;
    return candidate;
  }
  return null;
}

/**
 * Detect a tool call that the model rendered as text instead of sending as a
 * structured call. Whole-line `name(...)`, indented lines, XML wrappers, and
 * JSON `{"name":"..."}` objects, YAML `name:` / `tool:` mappings, TOML
 * `name = "create_file"` assignments, fenced blocks, and Anthropic
 * `<function_calls>` wrappers count; ordinary prose with parentheses must
 * not change the exit status.
 */
export function findUnexecutedProseToolCall(
  resultText: string,
  knownToolNames: Iterable<string>,
  executedToolNames: Iterable<string>,
): UnexecutedProseToolCall | null {
  const known = new Set(knownToolNames);
  const executed = new Set(executedToolNames);
  const lineCandidates: UnexecutedProseToolCall[] = [];
  for (const rawLine of resultText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = LINE_CALL_PATTERN.exec(line);
    const toolName = match?.[1];
    if (!toolName) continue;
    lineCandidates.push({ toolName, line });
  }
  const fromLines = firstKnownUnexecuted(lineCandidates, known, executed);
  if (fromLines) return fromLines;

  const xmlCandidates: UnexecutedProseToolCall[] = [];
  for (const pattern of XML_TOOL_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(resultText)) !== null) {
      const toolName = match[1];
      if (!toolName) continue;
      xmlCandidates.push({ toolName, line: match[0] });
    }
  }
  const fromXml = firstKnownUnexecuted(xmlCandidates, known, executed);
  if (fromXml) return fromXml;

  const jsonCandidates: UnexecutedProseToolCall[] = [];
  JSON_TOOL_PATTERN.lastIndex = 0;
  let jsonMatch: RegExpExecArray | null;
  while ((jsonMatch = JSON_TOOL_PATTERN.exec(resultText)) !== null) {
    const toolName = jsonMatch[1];
    if (!toolName || !hasToolCallContext(resultText, jsonMatch.index, jsonMatch[0].length)) continue;
    jsonCandidates.push({ toolName, line: jsonMatch[0] });
  }
  const fromJson = firstKnownUnexecuted(jsonCandidates, known, executed);
  if (fromJson) return fromJson;

  const yamlCandidates: UnexecutedProseToolCall[] = [];
  YAML_TOOL_PATTERN.lastIndex = 0;
  let yamlMatch: RegExpExecArray | null;
  while ((yamlMatch = YAML_TOOL_PATTERN.exec(resultText)) !== null) {
    const toolName = yamlMatch[1];
    if (!toolName || !hasToolCallContext(resultText, yamlMatch.index, yamlMatch[0].length)) continue;
    yamlCandidates.push({ toolName, line: yamlMatch[0] });
  }
  const fromYaml = firstKnownUnexecuted(yamlCandidates, known, executed);
  if (fromYaml) return fromYaml;

  const tomlCandidates: UnexecutedProseToolCall[] = [];
  TOML_TOOL_PATTERN.lastIndex = 0;
  let tomlMatch: RegExpExecArray | null;
  while ((tomlMatch = TOML_TOOL_PATTERN.exec(resultText)) !== null) {
    const toolName = tomlMatch[1];
    if (!toolName || !hasToolCallContext(resultText, tomlMatch.index, tomlMatch[0].length)) continue;
    tomlCandidates.push({ toolName, line: tomlMatch[0] });
  }
  return firstKnownUnexecuted(tomlCandidates, known, executed);
}

export function resolveHeadlessTurnExitCode(
  resultText: string,
  knownToolNames: Iterable<string>,
  executedToolNames: Iterable<string>,
): number {
  if (findUnexecutedProseToolCall(resultText, knownToolNames, executedToolNames)) {
    return 3;
  }
  return resolveHeadlessResultExitCode(resultText);
}
