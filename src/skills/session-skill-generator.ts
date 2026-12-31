/**
 * Session Skill Generator
 *
 * Proposes a reusable authored skill from a complex session.
 * Triggered at session end when the session was hard enough:
 * many tool calls, recovered errors, several files touched.
 *
 * - Passes through the security scanner (scanSkillFile) before install.
 * - Stages under .codebuddy/skill-proposals (outside skill discovery).
 * - Only an explicit acceptance installs into .codebuddy/skills.
 *
 * @module skills/session-skill-generator
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { scanDeniesInstall, scanFile as scanSkillFile } from '../security/skill-scanner.js';
import { getSkillRegistry } from './registry.js';

const SKILLS_DIR = '.codebuddy/skill-proposals';
const AUTHORED_PREFIX = 'authored-';

export interface SessionMetrics {
  toolCalls: number;
  errorsRecovered: number;
  filesTouched: string[];
  durationMs?: number;
  summary?: string;
}

export interface GeneratedSkill {
  name: string;
  slug: string;
  filePath: string;
  triggers: string[];
  description: string;
}

/** A session is "complex" when it crossed these thresholds. */
export const COMPLEXITY_THRESHOLDS = {
  minToolCalls: 8,
  minErrorsRecovered: 1,
  minFilesTouched: 2,
};

export function isComplexSession(m: SessionMetrics): boolean {
  return (
    m.toolCalls >= COMPLEXITY_THRESHOLDS.minToolCalls ||
    m.errorsRecovered >= COMPLEXITY_THRESHOLDS.minErrorsRecovered ||
    m.filesTouched.length >= COMPLEXITY_THRESHOLDS.minFilesTouched
  );
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'session';
}

function buildSkillMarkdown(skill: {
  name: string;
  description: string;
  triggers: string[];
  summary: string;
  files: string[];
  errors: number;
  toolCalls: number;
}): string {
  const triggers = skill.triggers.map(t => JSON.stringify(t)).join(', ');
  const files = skill.files.length
    ? skill.files.map((f) => `- \`${f}\``).join('\n')
    : '- (aucun chemin d’écriture enregistré ; les lectures ne sont pas comptées)';
  return `---
name: ${skill.name}
description: ${JSON.stringify(skill.description)}
triggers: [${triggers}]
tools: ["view_file", "search", "str_replace_editor", "bash"]
priority: 6
autoActivate: false
tags: ["authored", "session-generated", "auto"]
---

# ${skill.name}

Brouillon proposé à partir du transcript : il ne constitue pas une procédure vérifiée.

## Quand l’utiliser
Relire ce résumé, vérifier les résultats et compléter la méthode avant d’accepter
ce brouillon pour une tâche similaire.

## Mesures de la session
- Tool calls: ${skill.toolCalls}
- Erreurs récupérées : ${skill.errors}
- Fichiers ciblés par les outils d’écriture :
${files}

## Résumé de session à relire
${skill.summary}

## Vérifications avant réutilisation
1. Relire les chemins enregistrés et compléter la liste des fichiers utiles.
2. Reproduire le problème et vérifier les étapes proposées.
3. Garder les modifications petites et lancer les tests du projet.
`;
}

export interface GenerateOptions {
  workDir?: string;
  metrics: SessionMetrics;
  topic?: string;
  /** @deprecated Proposals are never registered until explicit acceptance. */
  register?: boolean;
}

/**
 * Stage a skill proposal, without installing or registering it.
 * Returns null when the session is not complex enough.
 */
export function generateSessionSkill(options: GenerateOptions): GeneratedSkill | null {
  const { metrics } = options;
  if (!isComplexSession(metrics)) {
    logger.debug('Session not complex enough for skill generation', { ...metrics });
    return null;
  }

  const cwd = options.workDir ?? process.cwd();
  const topic = options.topic?.trim() || metrics.summary?.split(/[.!?]/)[0]?.trim() || 'complex-task';
  const slug = slugify(topic);
  const fingerprint = createHash('sha256').update(JSON.stringify({ topic, metrics })).digest('hex').slice(0, 8);
  const name = `${AUTHORED_PREFIX}${slug}-${fingerprint}`;
  const triggers = Array.from(
    new Set([
      slug,
      ...topic.toLowerCase().split(/\s+/).filter((w) => w.length >= 4).slice(0, 4),
      'session-generated',
    ]),
  );

  const description = `Résumé de session proposé à relire sur ${topic}.`;
  const markdown = buildSkillMarkdown({
    name,
    description,
    triggers,
    summary: metrics.summary || `Solved a complex task involving ${metrics.filesTouched.length} files and ${metrics.errorsRecovered} recovered errors.`,
    files: metrics.filesTouched,
    errors: metrics.errorsRecovered,
    toolCalls: metrics.toolCalls,
  });

  const skillDir = path.join(cwd, SKILLS_DIR, name);
  const filePath = path.join(skillDir, 'SKILL.md');
  fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, markdown, { mode: 0o600, flag: 'wx' });

  // Security scan before registration. An unread file is not a clean skill.
  try {
    const scan = scanSkillFile(filePath);
    if (scanDeniesInstall(scan)) {
      logger.warn('Authored skill blocked by security scanner', {
        name,
        findings: scan.findings.map((f) => f.description),
      });
      fs.rmSync(skillDir, { recursive: true, force: true });
      return null;
    }
  } catch {
    logger.warn('Authored skill blocked by security scanner', {
      name,
      findings: ['the scanner did not read a regular file'],
    });
    try {
      fs.rmSync(skillDir, { recursive: true, force: true });
    } catch {
      // Removal failed. Registration is still refused by the null return.
    }
    return null;
  }

  const result: GeneratedSkill = { name, slug, filePath, triggers, description };
  logger.debug('Session skill proposed', { ...result });
  return result;
}

/** Convenience: run generation from a lifecycle session-end event. */
export function maybeGenerateFromSessionEnd(
  metrics: SessionMetrics,
  topic?: string,
  workDir?: string,
): GeneratedSkill | null {
  return generateSessionSkill({ metrics, topic, workDir });
}

/** Pending drafts are deliberately kept outside every registry discovery path. */
export function listSessionSkillProposals(workDir = process.cwd()): Array<{ name: string; filePath: string }> {
  const root = path.join(workDir, SKILLS_DIR);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^authored-[a-z0-9-]+$/.test(entry.name))
    .map(entry => ({ name: entry.name, filePath: path.join(root, entry.name, 'SKILL.md') }))
    .filter(entry => fs.existsSync(entry.filePath) && fs.lstatSync(entry.filePath).isFile());
}

/** Called only by the user's explicit `buddy skills accept <name> --yes`. */
export function acceptSessionSkillProposal(name: string, workDir = process.cwd()): string {
  const proposal = listSessionSkillProposals(workDir).find(item => item.name === name);
  if (!proposal) throw new Error('Proposition introuvable. buddy skills proposals');
  if (scanDeniesInstall(scanSkillFile(proposal.filePath))) {
    throw new Error('Proposition bloquée par le scanner de sécurité.');
  }
  const targetDir = path.join(workDir, '.codebuddy', 'skills', name);
  // Never overwrite an existing skill, including one authored by the user.
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const target = path.join(targetDir, 'SKILL.md');
  fs.copyFileSync(proposal.filePath, target, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target, 0o600);
  try {
    getSkillRegistry().registerSkillFileSync(target, 'workspace');
  } catch (error) {
    fs.unlinkSync(target);
    throw error;
  }
  fs.rmSync(path.dirname(proposal.filePath), { recursive: true });
  return target;
}
