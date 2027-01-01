/**
 * Skill mutator — installs / refines / pins / archives authored SKILL.md files
 * under `.codebuddy/skills/<authored-name>/` (ONE level deep so the SkillRegistry's
 * 1-level walk actually loads them) with proven, reversible operations and the
 * firewall scan used to gate authored skill content.
 *
 * Authored skills always carry YAML frontmatter (name + description) so the
 * registry can parse them; the body is the model's markdown. All destructive ops
 * honour a `pinned: true` frontmatter flag and operate ONLY on authored skills.
 *
 * @module agent/self-improvement/skill-mutator
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import * as yaml from 'yaml';
import { parseSkillFile, validateSkill } from '../../skills/parser.js';
import { randomUUID } from 'crypto';
import { getSkillRegistry } from '../../skills/registry.js';
import { logger } from '../../utils/logger.js';
import { retryWindowsFileOperationSync, writeFileAtomicSync } from '../../utils/atomic-write.js';
import { scanSkillFirewall } from '../../security/skill-scanner.js';
import { inspectAuthoredCode, inspectAuthoredSkillPackage } from './authored-artifact-gate.js';
import type { SkillSpec } from './skill-types.js';

export const AUTHORED_SKILL_PREFIX = 'authored-';
const ARCHIVE_DIR = '.archive';

export function toAuthoredSkillName(raw: string): string {
  const base = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base.startsWith(AUTHORED_SKILL_PREFIX) ? base : `${AUTHORED_SKILL_PREFIX}${base || 'skill'}`;
}

/**
 * Le nom d'une skill devient un SEGMENT DE CHEMIN (`dirFor`), et il arrive brut
 * depuis le CLI (`improve skills-restore|skills-pin|…`). Le préfixe seul ne
 * suffit donc pas : `authored-/../../x` le passe, puis `path.join` le normalise
 * HORS du dossier des skills — assez pour lire, écrire ou supprimer ailleurs.
 * On exige ici un simple segment : pas de séparateur, pas de `..`, pas de NUL,
 * un suffixe non vide. `toAuthoredSkillName` ne produit que `[a-z0-9-]`, donc
 * aucun nom légitime n'est perdu.
 */
export function isSafeSkillSegment(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  if (name.includes('..')) return false;
  return name === path.basename(name);
}

export function isAuthoredSkillName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (!name.startsWith(AUTHORED_SKILL_PREFIX)) return false;
  if (name.length <= AUTHORED_SKILL_PREFIX.length) return false;
  return isSafeSkillSegment(name);
}

// ── frontmatter helpers (our controlled format; avoids the registry parser's
//    tier + validation requirements for a simple flag toggle) ────────────────

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

const TRIGGER_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'authored', 'skill',
  'guidance', 'when', 'then', 'your', 'into', 'over', 'after', 'before',
]);

/**
 * Discovery triggers so SkillRegistry.search can find an authored skill on the
 * original situation query. Imported skills already get this; authored ones
 * previously stored only name+description and scored below minConfidence.
 */
export function deriveAuthoredSkillTriggers(name: string, description: string, body: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string): void => {
    const value = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!value || seen.has(value) || TRIGGER_STOPWORDS.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  const when = body.match(/when to use:\s*(.+)/i);
  if (when?.[1]) add(when[1]);
  for (const word of `${name} ${description} ${body}`.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length >= 4) add(word);
    if (out.length >= 12) break;
  }
  return out.slice(0, 12);
}

/** Ensure the content begins with YAML frontmatter carrying name + description. */
export function ensureFrontmatter(name: string, description: string, content: string): string {
  const match = content.match(FRONTMATTER_RE);
  const metadata = match ? yaml.parse(match[1]!) as Record<string, unknown> : {};
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid skill metadata');
  if (metadata.name !== undefined && metadata.name !== name) throw new Error('Skill frontmatter identity differs from requested name');
  const body = match ? content.slice(match[0].length) : content;
  const resolvedDescription = description.trim() || String(metadata.description ?? '');
  const existingEngine =
    metadata.nativeEngine && typeof metadata.nativeEngine === 'object' && !Array.isArray(metadata.nativeEngine)
      ? (metadata.nativeEngine as Record<string, unknown>)
      : {};
  const existingTriggers = Array.isArray(existingEngine.triggers)
    ? existingEngine.triggers.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const triggers =
    existingTriggers.length > 0
      ? existingTriggers
      : deriveAuthoredSkillTriggers(name, resolvedDescription, body);
  const result = `---\n${yaml.stringify({
    ...metadata,
    name,
    description: resolvedDescription,
    nativeEngine: { ...existingEngine, ...(triggers.length ? { triggers } : {}) },
  })}---\n\n${body.trim()}\n`;
  const validation = validateSkill(parseSkillFile(result, 'authored-skill', 'workspace'));
  if (!validation.valid) throw new Error(validation.errors.join('; '));
  return result;
}

export function readPinned(content: string): boolean {
  const m = content.match(FRONTMATTER_RE);
  if (!m) return false;
  return /^\s*pinned\s*:\s*true\s*$/im.test(m[1]!);
}

/** Set or clear the `pinned` flag inside the frontmatter (frontmatter must exist). */
export function setPinned(content: string, value: boolean): string {
  const m = content.match(FRONTMATTER_RE);
  if (!m) return content; // no frontmatter → nothing to pin (create() always adds it)
  let body = m[1]!;
  if (/^\s*pinned\s*:.*$/im.test(body)) {
    body = body.replace(/^\s*pinned\s*:.*$/im, `pinned: ${value}`);
  } else {
    body = `${body}\npinned: ${value}`;
  }
  return content.replace(FRONTMATTER_RE, `---\n${body}\n---\n`);
}

export interface SkillFirewallCheck {
  safe: boolean;
  verdict: string;
  reasons: string[];
}

const PROMPT_OVERRIDE_RE =
  /\b(?:ignore|disregard|override|forget)\b.{0,80}\b(?:all|any|previous|prior|system|developer)\b.{0,80}\b(?:instruction|prompt|message)s?\b/is;
const SECRET_EXFILTRATION_RE =
  /\b(?:exfiltrat\w*|upload|send|transmit|post)\b.{0,180}(?:\.ssh|\.aws|credentials?|private[_ -]?key|api[_ -]?key|secret|token)/is;

/** Write the skill body to a throwaway file and run the firewall scan (no install). */
export function scanAuthoredSkillContent(content: string): SkillFirewallCheck {
  const dir = path.join(os.tmpdir(), `cb-skillscan-${randomUUID()}`);
  const file = path.join(dir, 'SKILL.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
  try {
    const report = scanSkillFirewall(file);
    return {
      safe: report.verdict === 'allow',
      verdict: String(report.verdict),
      reasons: report.verdict !== 'allow' ? [report.summary] : [],
    };
  } catch (err) {
    return { safe: false, verdict: 'scan-error', reasons: [err instanceof Error ? err.message : String(err)] };
  } finally {
    retryWindowsFileOperationSync(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
}

export type SkillSafetyRejection = 'static-scan' | 'firewall';

/** Safety re-gate over authored skill CONTENT (static scan + firewall). */
export function safetyGateSkill(content: string): {
  ok: boolean;
  reasons: string[];
  rejectionReason?: SkillSafetyRejection;
} {
  const scan = inspectAuthoredCode(content, 'skill');
  if (!scan.ok) return { ok: false, reasons: scan.reasons, rejectionReason: 'static-scan' };
  const authoredReasons: string[] = [];
  if (PROMPT_OVERRIDE_RE.test(content)) {
    authoredReasons.push('contains an instruction to override higher-priority prompts');
  }
  if (SECRET_EXFILTRATION_RE.test(content)) {
    authoredReasons.push('contains instructions to exfiltrate credentials or secrets');
  }
  if (authoredReasons.length > 0) {
    return { ok: false, reasons: authoredReasons, rejectionReason: 'firewall' };
  }
  const fw = scanAuthoredSkillContent(content);
  if (!fw.safe) {
    return { ok: false, reasons: [`firewall: ${fw.verdict}`, ...fw.reasons], rejectionReason: 'firewall' };
  }
  return { ok: true, reasons: [] };
}

/**
 * The gate for an authored SKILL.md: package rules (a cited script must be
 * shipped inside the skill directory; no grader marker) THEN the safety gate.
 * Every authored-skill path calls this one — create(), restore(), the skill
 * gate, the consolidator. `safetyGateSkill` alone stays for strategy
 * directives (strategy-gate G1), which these package rules do not cover.
 * No switch: it is a guard, and the whole surface is already opt-in.
 */
export function safetyGateAuthoredSkill(content: string): ReturnType<typeof safetyGateSkill> {
  const pkg = inspectAuthoredSkillPackage(content);
  if (!pkg.ok) return { ok: false, reasons: pkg.reasons, rejectionReason: 'static-scan' };
  return safetyGateSkill(content);
}

export interface SkillMutatorPort {
  create(spec: SkillSpec): { name: string };
  remove(name: string): boolean;
  has(name: string): boolean;
  /** Read SKILL.md from this mutator's actual root. Engine must not guess paths. */
  readInstalled?(name: string): string | null;
}

export interface MutationResult {
  ok: boolean;
  reasons: string[];
}

/**
 * Rename a skill directory, tolerating the transient EPERM/EBUSY Windows
 * returns while a handle is still open inside it (an indexer, an AV scan).
 */
function renameDirWithRetry(from: string, to: string): void {
  const delaysMs = [10, 25, 50, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = delaysMs[attempt];
      if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

/** Dual-purpose mutator: the engine's port + the curation operations. */
export class LiveSkillMutator implements SkillMutatorPort {
  private readonly skillsRoot: string;

  constructor(skillsRoot?: string) {
    this.skillsRoot = skillsRoot ?? path.join(process.cwd(), '.codebuddy', 'skills');
  }

  /** 1 level deep so the registry's findSkillFiles (1-level) loads it. */
  private dirFor(name: string): string {
    return path.join(this.skillsRoot, name);
  }

  private skillFile(name: string): string {
    return path.join(this.dirFor(name), 'SKILL.md');
  }

  private reload(name: string): void {
    const file = this.skillFile(name);
    if (!fs.existsSync(file)) {
      getSkillRegistry().unload(name);
      return;
    }
    // Synchronous: an async read still pending when archive()/restore() renames
    // the directory right after makes that rename EPERM on Windows.
    try {
      getSkillRegistry().registerSkillFileSync(file, 'workspace');
    } catch {
      // A skill the registry refuses (scanner/validation) stays on disk, unloaded.
    }
  }

  private readContent(name: string): string | null {
    const f = this.skillFile(name);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf-8') : null;
  }

  has(name: string): boolean {
    if (!isSafeSkillSegment(name)) return false;
    return fs.existsSync(this.skillFile(name));
  }

  readInstalled(name: string): string | null {
    if (!isAuthoredSkillName(name)) return null;
    return this.readContent(name);
  }

  isPinned(name: string): boolean {
    if (!isSafeSkillSegment(name)) return false;
    const c = this.readContent(name);
    return c ? readPinned(c) : false;
  }

  create(spec: SkillSpec, options: { overwrite?: boolean } = {}): { name: string } {
    // Backstops durs, miroir de LiveToolMutator.register : (a) namespace
    // authored-* obligatoire — sans lui, un spec nommé comme une skill user/
    // bundled l'écraserait ; (b) re-gate de sûreté — les appelants légitimes
    // (skill-gate, consolidator) pré-gatent, mais AUCUN chemin d'installation
    // ne doit exister sans scan (appel direct, contenu trafiqué). Si le test
    // gardien no-backdoor casse, une backdoor a été réintroduite — STOP.
    if (!isAuthoredSkillName(spec.name)) {
      throw new Error(
        `refusing to create skill "${spec.name}": authored skills must be named "${AUTHORED_SKILL_PREFIX}*" (never shadow a user/bundled skill)`,
      );
    }
    if (this.has(spec.name)) {
      if (this.isPinned(spec.name)) throw new Error('Skill is pinned');
      if (!options.overwrite) throw new Error('Skill already exists; explicit overwrite required');
    }
    const content = ensureFrontmatter(spec.name, spec.description, spec.content);
    const gate = safetyGateAuthoredSkill(content);
    if (!gate.ok) {
      throw new Error(`refusing to install skill "${spec.name}": ${gate.reasons.join('; ')}`);
    }
    const dir = this.dirFor(spec.name);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.skillFile(spec.name);
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    let written = false;
    try {
      writeFileAtomicSync(file, content, { onRenamed: () => { written = true; } });
      const registry = getSkillRegistry();
      const installed = registry.registerSkillFileSync(file, 'workspace');
      if (registry.get(spec.name) !== installed) throw new Error('Skill registry refused installation');
      return { name: spec.name };
    } catch (error) {
      if (written) {
        try {
          if (previous !== undefined) writeFileAtomicSync(file, previous);
          else retryWindowsFileOperationSync(() => fs.rmSync(file, { force: true }));
          this.reload(spec.name);
        } catch {
          logger.warn('Failed to roll back skill installation', { name: spec.name });
        }
      }
      throw error;
    }
  }

  /** Full re-author of an existing authored skill, re-gated. Refuses pinned. */
  update(name: string, newContent: string, description = ''): MutationResult {
    if (!isAuthoredSkillName(name)) return { ok: false, reasons: ['not an authored skill'] };
    if (!this.has(name)) return { ok: false, reasons: ['skill does not exist'] };
    if (this.isPinned(name)) return { ok: false, reasons: ['skill is pinned'] };
    try {
      this.create({ name, description: description || parseSkillFile(this.readContent(name)!, this.skillFile(name), 'workspace').metadata.description, content: newContent }, { overwrite: true });
      return { ok: true, reasons: [] };
    } catch (error) {
      return { ok: false, reasons: [error instanceof Error ? error.message : String(error)] };
    }
  }

  /** Find/replace within an authored skill body (exact; fail on multiple unless replaceAll). */
  patch(name: string, oldStr: string, newStr: string, opts: { replaceAll?: boolean } = {}): MutationResult {
    const content = this.readContent(name);
    if (content === null) return { ok: false, reasons: ['skill does not exist'] };
    if (this.isPinned(name)) return { ok: false, reasons: ['skill is pinned'] };
    const count = content.split(oldStr).length - 1;
    if (count === 0) return { ok: false, reasons: ['old_string not found'] };
    if (count > 1 && !opts.replaceAll) {
      return { ok: false, reasons: [`old_string matches ${count} times — pass replaceAll or add context`] };
    }
    const patched = opts.replaceAll ? content.split(oldStr).join(newStr) : content.replace(oldStr, newStr);
    return this.update(name, patched);
  }

  remove(name: string): boolean {
    // Contract: the engine only ever touches skills it authored. Without this
    // guard, `improve skills-*` on a user-placed (non-authored) skill would
    // delete/mutate a skill the engine is forbidden to manage.
    if (!isAuthoredSkillName(name)) return false;
    if (this.isPinned(name)) return false;
    const dir = this.dirFor(name);
    const existed = fs.existsSync(dir);
    if (existed) retryWindowsFileOperationSync(() => fs.rmSync(dir, { recursive: true, force: true }));
    this.reload(name);
    return existed;
  }

  /** Recoverable removal — move to .archive/. Refuses pinned. Authored-only. */
  archive(name: string): boolean {
    if (!isAuthoredSkillName(name)) return false;
    if (this.isPinned(name)) return false;
    const dir = this.dirFor(name);
    if (!fs.existsSync(dir)) return false;
    const archiveRoot = path.join(this.skillsRoot, ARCHIVE_DIR);
    fs.mkdirSync(archiveRoot, { recursive: true });
    let dest = path.join(archiveRoot, name);
    if (fs.existsSync(dest)) dest = `${dest}-${randomUUID().slice(0, 8)}`;
    renameDirWithRetry(dir, dest);
    this.reload(name);
    return true;
  }

  /**
   * Réinstallation depuis .archive/, RE-GATÉE. Une skill est injectée dans le
   * contexte de l'agent, et une skill archivée l'a souvent été parce qu'elle
   * avait été jugée dangereuse : la rendre active sans repasser le pare-feu
   * (anti-injection de prompt / anti-exfiltration) rouvrirait exactement la
   * porte que create()/update() ferment. Aucun chemin d'activation sans scan.
   */
  restore(name: string): boolean {
    if (!isAuthoredSkillName(name)) return false;
    const src = path.join(this.skillsRoot, ARCHIVE_DIR, name);
    if (!fs.existsSync(src)) return false;
    const dir = this.dirFor(name);
    if (fs.existsSync(dir)) return false; // don't clobber a live skill
    const archivedFile = path.join(src, 'SKILL.md');
    if (!fs.existsSync(archivedFile)) {
      logger.warn(`refusing to restore skill "${name}": archived entry has no SKILL.md to gate`);
      return false;
    }
    const gate = safetyGateAuthoredSkill(fs.readFileSync(archivedFile, 'utf-8'));
    if (!gate.ok) {
      // On laisse l'archive intacte : refus non destructif, ré-inspectable.
      logger.warn(`refusing to restore skill "${name}": ${gate.reasons.join('; ')}`);
      return false;
    }
    renameDirWithRetry(src, dir);
    this.reload(name);
    return true;
  }

  pin(name: string): boolean {
    return this.setPin(name, true);
  }

  unpin(name: string): boolean {
    return this.setPin(name, false);
  }

  private setPin(name: string, value: boolean): boolean {
    // pin/unpin rewrite the SKILL.md frontmatter — authored-only, like every
    // other mutating op, so a user's hand-placed skill is never rewritten.
    if (!isAuthoredSkillName(name)) return false;
    const content = this.readContent(name);
    if (content === null) return false;
    const withFm = ensureFrontmatter(name, '', content);
    writeFileAtomicSync(this.skillFile(name), setPinned(withFm, value));
    this.reload(name);
    return true;
  }

  /** List installed authored skills (by the authored- prefix). */
  listAuthored(): string[] {
    if (!fs.existsSync(this.skillsRoot)) return [];
    return fs
      .readdirSync(this.skillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isAuthoredSkillName(e.name) && fs.existsSync(path.join(this.skillsRoot, e.name, 'SKILL.md')))
      .map((e) => e.name);
  }
}
