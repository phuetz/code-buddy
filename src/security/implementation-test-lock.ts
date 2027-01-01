/**
 * Verrou de la phase d'implémentation de `buddy loop` / `/loop`.
 * Les tests déjà présents sont en lecture seule ; créer un fichier absent reste permis.
 * Opt-out : `--allow-test-edits`. Le verrou n'est pas une clé de GoalState
 * (ça réécrirait les instantanés) et n'est pas lié à `verifyGated`
 * (`--no-verify` doit le garder).
 */
import path from 'node:path';
import { restrictionPath } from './path-comparison.js';
import { rootForms } from './protected-project-paths.js';
import { matchGlob } from '../utils/glob-utils.js';

export const DEFAULT_TEST_LOCK_GLOBS = ['tests/**', '**/*.test.*', '**/*.spec.*'] as const;

export const IMPLEMENTATION_TEST_LOCK_NOTICE =
  'Phase d\'implémentation : les fichiers de tests déjà présents sont en lecture seule ' +
  '(tests/**, **/*.test.*, **/*.spec.*, ou les motifs de cette boucle). Créer un nouveau ' +
  'fichier de test reste permis. Si un test existant te paraît faux, appelle ' +
  'flag_inconsistent_test (fichier, test, raison) au lieu de le modifier.';

export interface ImplementationTestLock {
  /** Racine lexicale demandée. Les appelants historiques lisent ce champ. */
  root: string;
  /** Racine lexicale et sa forme canonique. Un lien ne doit pas rater le verrou. */
  roots: readonly string[];
  patterns: readonly string[];
}

let armed: ImplementationTestLock | null = null;

export function armImplementationTestLock(root: string, patterns?: readonly string[]): void {
  const cleaned = (patterns ?? []).map((pattern) => pattern.trim()).filter(Boolean);
  const lexical = path.resolve(root);
  armed = {
    root: lexical,
    roots: rootForms(lexical),
    patterns: cleaned.length > 0 ? [...cleaned] : [...DEFAULT_TEST_LOCK_GLOBS],
  };
}

export function disarmImplementationTestLock(): void {
  armed = null;
}

export function getImplementationTestLock(): ImplementationTestLock | null {
  if (!armed) return null;
  return { root: armed.root, roots: [...armed.roots], patterns: [...armed.patterns] };
}

export function matchesImplementationTestLock(relPosix: string): boolean {
  if (!armed) return false;
  return armed.patterns.some((pattern) => matchGlob(restrictionPath(relPosix).key, restrictionPath(pattern).key));
}

export function implementationTestLockMessage(rel: string): string {
  return `Refusé : « ${rel} » est un test existant, en lecture seule pendant la phase d'implémentation de la boucle. Crée un nouveau fichier de test, ou signale celui-ci avec flag_inconsistent_test. Opt-out : --allow-test-edits.`;
}

export function appendImplementationTestLockNotice(prompt: string): string {
  if (!armed) return prompt;
  if (prompt.includes('flag_inconsistent_test')) return prompt;
  return `${prompt}\n\n${IMPLEMENTATION_TEST_LOCK_NOTICE}`;
}

const LOOP_CONTROL = new Set(['', 'status', 'pause', 'resume', 'clear', 'stop', 'done']);

export interface ParsedLoopInvocation {
  goalArgs: string[];
  allowTestEdits: boolean;
  testLockGlobs?: string[];
  control: boolean;
}

/** Retire les drapeaux du texte d'objectif. Les sous-commandes ne sont pas réarmées. */
export function parseLoopInvocation(args: readonly string[]): ParsedLoopInvocation {
  const goalArgs: string[] = [];
  let allowTestEdits = false;
  let testLockGlobs: string[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--allow-test-edits') {
      allowTestEdits = true;
      continue;
    }
    if (arg === '--test-lock-globs') {
      const next = args[i + 1];
      i += 1;
      if (typeof next === 'string') {
        testLockGlobs = next.split(',').map((part) => part.trim()).filter(Boolean);
      }
      continue;
    }
    if (arg.startsWith('--test-lock-globs=')) {
      testLockGlobs = arg.slice('--test-lock-globs='.length).split(',').map((part) => part.trim()).filter(Boolean);
      continue;
    }
    goalArgs.push(arg);
  }
  const joined = goalArgs.join(' ').trim().toLowerCase();
  return {
    goalArgs,
    allowTestEdits,
    ...(testLockGlobs && testLockGlobs.length > 0 ? { testLockGlobs } : {}),
    control: LOOP_CONTROL.has(joined),
  };
}
