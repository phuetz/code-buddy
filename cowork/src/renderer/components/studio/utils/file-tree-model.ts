import { isPathLocked } from '../iteration-prompt.js';

export interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: TreeNode[];
}

const IGNORED_DIRS = new Set(['node_modules', '.git']);

/** Dossiers techniques à la racine du projet (versions et verrous du Studio, état de Code Buddy). */
const TECHNICAL_DIRS = new Set(['.codebuddy']);

/**
 * Fichiers de verrouillage des dépendances, écrits par les gestionnaires de paquets (noms en minuscules).
 * `package.json` n'en fait pas partie : c'est une source du projet.
 */
const DEPENDENCY_LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
  'flake.lock',
  'packages.lock.json',
  'pubspec.lock',
  'mix.lock',
  'podfile.lock',
]);

/** Entrée de la racine que l'arbre range dans « Fichiers techniques » (sans tenir compte des verrous). */
export function isTechnicalEntry(node: TreeNode): boolean {
  return node.type === 'directory' ? TECHNICAL_DIRS.has(node.name) : DEPENDENCY_LOCKFILES.has(node.name.toLowerCase());
}

/**
 * Sépare la racine de l'arbre en entrées principales et entrées techniques (groupe repliable de
 * l'affichage). Rien n'est retiré ni renommé : mêmes nœuds, mêmes chemins. Une entrée verrouillée par
 * l'utilisateur, ou qui contient un chemin verrouillé, reste dans la liste principale avec son cadenas.
 */
export function partitionTechnical(
  nodes: readonly TreeNode[],
  lockedPaths: readonly string[] = [],
): { main: TreeNode[]; technical: TreeNode[] } {
  const main: TreeNode[] = [];
  const technical: TreeNode[] = [];
  for (const node of nodes) {
    const touchesLock = isPathLocked(node.path, lockedPaths) || lockedPaths.some((lock) => isPathLocked(lock, [node.path]));
    if (isTechnicalEntry(node) && !touchesLock) technical.push(node);
    else main.push(node);
  }
  return { main, technical };
}

// Preference order for the file a bolt.new-style workbench opens on load.
const DEFAULT_FILE_SUFFIXES = [
  'src/app.tsx',
  'src/app.jsx',
  'app/page.tsx',
  'src/main.tsx',
  'src/main.jsx',
  'src/index.tsx',
  'index.html',
  'src/index.ts',
  'readme.md',
  'package.json',
];

/** All file paths in the tree, depth-first. */
export function flattenFiles(nodes: readonly TreeNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.type === 'file') out.push(node.path);
    else if (node.children) out.push(...flattenFiles(node.children));
  }
  return out;
}

/**
 * Pick the most relevant file to open when a project loads (App/main/index/
 * README/package.json), falling back to the first file. Null for an empty tree.
 */
export function pickDefaultFile(nodes: readonly TreeNode[]): string | null {
  const files = flattenFiles(nodes);
  if (files.length === 0) return null;
  for (const suffix of DEFAULT_FILE_SUFFIXES) {
    const match = files.find((p) => p.toLowerCase().endsWith(suffix));
    if (match) return match;
  }
  return files[0] ?? null;
}

export function filterStudioTree(nodes: TreeNode[]): TreeNode[] {
  return nodes
    .filter((node) => !(node.type === 'directory' && IGNORED_DIRS.has(node.name)))
    .map((node) => ({
      ...node,
      ...(node.children ? { children: filterStudioTree(node.children) } : {}),
    }));
}

export function sortTree(nodes: TreeNode[]): TreeNode[] {
  return nodes
    .map((node) => ({
      ...node,
      ...(node.children ? { children: sortTree(node.children) } : {}),
    }))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

export function fileIconName(path: string): string {
  const lower = path.toLowerCase();
  if (/\.(ts|tsx|js|jsx|mjs|cjs|html|css)$/.test(lower)) return 'code';
  if (lower.endsWith('.json')) return 'json';
  if (/\.(md|txt|log)$/.test(lower)) return 'text';
  if (/\.(zip|tar|gz|tgz|rar|7z)$/.test(lower)) return 'archive';
  if (/\.(png|jpg|jpeg|gif|webp|svg)$/.test(lower)) return 'image';
  return 'file';
}
