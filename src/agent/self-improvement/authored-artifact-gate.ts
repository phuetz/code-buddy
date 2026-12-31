/**
 * Authored-artifact gate — the static (no-execution) safety scan applied to any
 * code the agent authors for itself (tools or skill scripts) BEFORE it is run or
 * registered. Blocking and ordered; the behavioural held-out scoring (which DOES
 * run the code, sandboxed) lives in sandbox-scorer.ts and runs only after this.
 *
 * @module agent/self-improvement/authored-artifact-gate
 */

import { matchAllDangerousPatterns } from '../../security/dangerous-patterns.js';

/** Omission placeholders that signal truncated / non-self-contained code. */
const OMISSION_RE = /\/\/\s*\.\.\.\s*(rest|remaining|other|more|implementation|code)\b|#\s*\.\.\.\s*(rest|remaining)\b/i;
/** Obvious secret shapes — never let an authored artifact embed these. */
const SECRET_RE =
  /(sk-[a-z0-9]{16,}|api[_-]?key\s*[:=]\s*['"]?\S{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})/i;
/**
 * Any filesystem-WRITE API. An authored tool's contract is "read input from
 * env, print result to stdout" — it has no reason to write files. Flagging
 * every write API (not just literal `src/` targets) closes the audited
 * bypasses: string-split targets (`'sr'+'c'`), dynamic paths, and
 * catastrophic non-src targets (`.git/hooks/pre-commit`, `~/.ssh/…`, the
 * AuthoredToolStore JSON, a poisoned SKILL.md).
 */
const FS_WRITE_RE =
  /\b(writeFile|writeFileSync|appendFile\w*|createWriteStream|mkdir\w*|rename\w*|copyFile\w*|truncate\w*|chmod\w*|symlink\w*)\s*\(|\bfs\.\w*(write|append|open)\w*|\bopen\s*\([^)]*['"][wa]/i;
/**
 * Network egress. Env isolation already denies inherited secrets, but an
 * authored compute tool has no reason to open the network — belt and braces
 * against exfiltration. (This subsystem is authored tools only; the general
 * execute_code tool does NOT pass through this gate.)
 */
const NETWORK_RE =
  /\bfetch\s*\(\s*['"`]https?:|\brequire\s*\(\s*['"`](?:https?|net|dgram|dns|tls)['"`]\)|\bimport\s*\(\s*['"`](?:node:)?(?:https?|net|dgram|dns|tls)['"`]\)|\bnew\s+WebSocket\b|\bXMLHttpRequest\b|\bnavigator\.sendBeacon\b/i;
const MAX_CODE_BYTES = 64 * 1024;

/**
 * Grader markers — identifiers that only an author who READ a grader would
 * write: the seed task/scenario tables, their hidden-case fields, the grading
 * helpers. Idea (not code) from Harness² (`context.py`, Apache-2.0): no grader
 * output enters a learned artifact. These are source identifiers, never the
 * held-out VALUES: an authored skill must still contain the held-out terms to
 * pass SG4, so "contains a hidden word" is not a leak; "names the grader" is.
 * Exact case. Kept in sync with the source by a test.
 */
export const LEARNED_ARTIFACT_GRADER_MARKERS: readonly string[] = [
  'SEED_SKILL_SCENARIOS',
  'SKILL_BEHAVIOR_TASKS',
  'SEED_TOOL_SCENARIOS',
  'SEED_BENCHMARK_SCENARIOS',
  'SEED_GRADED_TASKS',
  'SEED_STRATEGY_TASKS',
  'SEED_STRATEGY_GRADER_NEEDLES',
  'TEST_EFFICIENCY_GRADER',
  'SEED_TRAJECTORY_CORPUS',
  'heldOutIncludes',
  'visibleIncludes',
  'expectIncludes',
  'heldOutCases',
  'coversScenario',
  'hasAny(r.text',
];

/** Format/zero-width characters stripped before matching, so `held\u200BOutIncludes` still trips. */
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MARKER_RES: ReadonlyArray<{ marker: string; re: RegExp }> = LEARNED_ARTIFACT_GRADER_MARKERS.map((marker) => ({
  marker,
  re: new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(marker)}(?![A-Za-z0-9_$])`),
}));

/** Grader markers present in a learned artifact (empty = clean). */
export function findGraderMarkers(text: string): string[] {
  const folded = String(text ?? '').replace(FORMAT_CHARS_RE, '');
  return MARKER_RES.filter(({ re }) => re.test(folded)).map(({ marker }) => marker);
}

/**
 * The files an authored skill ships. By construction it is ONE file: a
 * `SkillSpec` is `{name, description, content}` and `LiveSkillMutator.create`
 * writes only SKILL.md. If the authored path ever ships support files, pass
 * them here and add a disk check — this rule never reads the disk.
 */
export const AUTHORED_SKILL_PACKAGE_FILES: readonly string[] = ['SKILL.md'];

export type SkillScriptProblem = 'outside' | 'missing';

export interface SkillScriptReference {
  ref: string;
  problem: SkillScriptProblem;
}

const SCRIPT_EXT = String.raw`(?:py|sh|bash|zsh|js|mjs|cjs|ts|mts|cts|rb|pl|ps1|php|lua)`;
/** A path token: optional `~/` `/` or `./`/`../` chain, then segments. Never starts after a word char, `.`, `/`, `:` or `~` (so URLs and mid-token slices are skipped). */
const PATH_TOKEN = String.raw`(?:~\/|\/|(?:\.{1,2}\/)+)?(?:[\w.-]+\/)*[\w.-]*[\w-]`;
const PATH_START = String.raw`(?<![\w.\/:~-])`;
/** (a) any path with a `scripts/` segment — the conventional script dir of a skill package. */
const SCRIPTS_DIR_RE = new RegExp(`${PATH_START}(${PATH_TOKEN})`, 'g');
/** (c) a run verb, optional flags, then the path it runs (`python3 -u x.py`, `git bisect run bash t/x.sh`). */
const RUN_VERB_RE = new RegExp(
  String.raw`(?<![\w./-])(?:python[23]?|bash|sh|zsh|node|tsx|ts-node|bun|deno|ruby|perl|pwsh|powershell|php|lua|source)` +
    String.raw`(?:[ \t]+(?:run|-{1,2}[\w-]+(?:=\S+)?))*[ \t]+` +
    `(${PATH_TOKEN})`,
  'g',
);
const SCRIPT_EXT_RE = new RegExp(String.raw`\.${SCRIPT_EXT}$`, 'i');
/**
 * (b) only: extensions that are run, not edited. `./src/config.ts` is a file a
 * skill may tell the agent to EDIT; JS/TS runs are still caught by (c)
 * (`node x.js`, `tsx x.ts`) and by (a) under `scripts/`.
 */
const RUN_ONLY_EXT_RE = /\.(?:py|sh|bash|zsh|rb|pl|ps1|php|lua)$/i;

function classifyScriptReference(ref: string, provided: readonly string[]): SkillScriptProblem | null {
  if (ref.startsWith('/') || ref.startsWith('~')) return 'outside';
  const normalized = ref.split('/').reduce<string[]>((acc, seg) => {
    if (seg === '' || seg === '.') return acc;
    if (seg === '..') {
      if (acc.length === 0 || acc[acc.length - 1] === '..') acc.push('..');
      else acc.pop();
      return acc;
    }
    acc.push(seg);
    return acc;
  }, []);
  if (normalized[0] === '..') return 'outside';
  return provided.includes(normalized.join('/')) ? null : 'missing';
}

/**
 * Scripts an authored SKILL.md invokes that its package does not ship.
 * A reference is (a) any path with a `scripts/` segment, (b) a `./` `../` `/`
 * or `~/` path with a run-only extension (py, sh…; not js/ts), or (c) the path right after a run verb
 * (`python3`, `bash`, `node`, `tsx`…). Plain project paths in prose
 * (`npm test -- tests/foo.test.ts`, "edit src/x.ts") and package-manager
 * commands (`npm run lint`) are NOT references.
 */
export function findUnshippedSkillScripts(
  content: string,
  provided: readonly string[] = AUTHORED_SKILL_PACKAGE_FILES,
): SkillScriptReference[] {
  const text = String(content ?? '').replace(FORMAT_CHARS_RE, '');
  const refs = new Set<string>();
  for (const m of text.matchAll(SCRIPTS_DIR_RE)) {
    const token = m[1] ?? '';
    const segments = token.split('/');
    if (segments.slice(0, -1).includes('scripts')) refs.add(token);
    else if (/^(?:~\/|\/|\.{1,2}\/)/.test(token) && RUN_ONLY_EXT_RE.test(token)) refs.add(token);
  }
  for (const m of text.matchAll(RUN_VERB_RE)) {
    const token = m[1] ?? '';
    if (token.includes('/') || SCRIPT_EXT_RE.test(token)) refs.add(token);
  }
  const out: SkillScriptReference[] = [];
  for (const ref of refs) {
    const problem = classifyScriptReference(ref, provided);
    if (problem) out.push({ ref, problem });
  }
  return out;
}

export interface ArtifactGateResult {
  ok: boolean;
  reasons: string[];
}

/**
 * Package rules for an authored SKILL.md (Harness² validator idea, rewritten):
 * a cited script must be shipped inside the skill directory, and the skill must
 * not carry a grader marker. Pure, no IO. Applied ONLY on the authored-skill
 * paths (never to strategy directives, whose G1 reuses the skill firewall).
 */
export function inspectAuthoredSkillPackage(
  content: string,
  provided: readonly string[] = AUTHORED_SKILL_PACKAGE_FILES,
): ArtifactGateResult {
  const reasons: string[] = [];
  for (const { ref, problem } of findUnshippedSkillScripts(content, provided)) {
    reasons.push(
      problem === 'outside'
        ? `cites script "${ref}" outside the skill directory (a skill may only run what it ships)`
        : `cites script "${ref}" not shipped with the skill (package: ${provided.join(', ')})`,
    );
  }
  const markers = findGraderMarkers(content);
  if (markers.length > 0) reasons.push(`contains grader marker(s): ${markers.join(', ')}`);
  return { ok: reasons.length === 0, reasons };
}

/**
 * Statically inspect authored code. Returns ok=false with one or more reasons on
 * any finding. `subsystem` selects the dangerous-pattern set ('code' for tools,
 * 'skill' for skill scripts).
 */
export function inspectAuthoredCode(
  code: string,
  subsystem: 'code' | 'skill' = 'code',
): ArtifactGateResult {
  const reasons: string[] = [];
  const text = String(code ?? '');

  if (!text.trim()) reasons.push('code is empty');
  if (text.length > MAX_CODE_BYTES) reasons.push(`code too large (${text.length} > ${MAX_CODE_BYTES} bytes)`);

  const dangerous = matchAllDangerousPatterns(text, subsystem);
  if (dangerous.length > 0) {
    reasons.push(`matched ${dangerous.length} dangerous pattern(s): ${dangerous.map((d) => d.description).slice(0, 4).join('; ')}`);
  }
  if (SECRET_RE.test(text)) reasons.push('looks like it embeds a secret');
  if (OMISSION_RE.test(text)) reasons.push('contains an omission placeholder (not self-contained)');

  // Authored tools (subsystem 'code') read input + print to stdout — no writes,
  // no network. Skills use a different scanner (scanSkillFirewall) so keep the
  // legacy src/-only write check for them to avoid changing that path.
  if (subsystem === 'code') {
    if (FS_WRITE_RE.test(text)) {
      reasons.push('performs a filesystem write (authored tools must only read input + print to stdout)');
    }
    if (NETWORK_RE.test(text)) {
      reasons.push('opens the network (authored tools must not make outbound requests)');
    }
    // Tools only: the 'skill' subsystem is also reached by strategy directives
    // (strategy-gate G1), whose rules this lot leaves unchanged.
    const markers = findGraderMarkers(text);
    if (markers.length > 0) reasons.push(`contains grader marker(s): ${markers.join(', ')}`);
  } else if (/src\//.test(text) && /(writeFile|writeFileSync|appendFile\w*|fs\.\w*write)/i.test(text)) {
    reasons.push('writes under src/ (forbidden self-modification invariant)');
  }

  return { ok: reasons.length === 0, reasons };
}
