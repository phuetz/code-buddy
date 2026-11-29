/** Shared package boundary for discovery, firewall scans and support-file copies. */
import fs from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { logger } from '../utils/logger.js';

export type SkillIgnorePredicate = (filePath: string, isDirectory: boolean) => boolean;

/** Gitignore syntax, relative to each .skillignore, with nested overrides. */
export function createSkillIgnore(rootPath: string): SkillIgnorePredicate {
  const root = path.resolve(rootPath);
  const cache = new Map<string, Ignore | null>();
  const rulesAt = (dir: string): Ignore | null => {
    if (cache.has(dir)) return cache.get(dir)!;
    const file = path.join(dir, '.skillignore');
    let rules: Ignore | null = null;
    try {
      // Do not follow package-controlled symlinks to read ignore rules.
      if (!fs.lstatSync(file).isFile()) throw new Error(`Not a regular .skillignore: ${file}`);
      rules = ignore().add(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Invalid rules never suppress the scan or authorize an installation.
        // Continue without these exclusions; do not follow a package symlink.
        logger.warn(`[skills] .skillignore ignoré (règles non lues) : ${file}`, {
          reason: error instanceof Error ? error.message : String(error),
          code: (error as NodeJS.ErrnoException).code,
        });
      }
    }
    cache.set(dir, rules);
    return rules;
  };
  return (filePath, isDirectory) => {
    const relative = path.relative(root, path.resolve(filePath));
    if (!relative) return false;
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return true;
    const parts = relative.split(path.sep);
    const layers: Array<{ dir: string; rules: Ignore }> = [];
    let parent = root;
    for (let i = 0; i < parts.length; i++) {
      const rules = rulesAt(parent);
      if (rules) layers.push({ dir: parent, rules });
      const candidate = path.join(parent, parts[i]!);
      const directory = i < parts.length - 1 || isDirectory;
      let ignored = false;
      for (const layer of layers) {
        const name = path.relative(layer.dir, candidate).split(path.sep).join('/') + (directory ? '/' : '');
        const result = layer.rules.test(name);
        if (result.ignored) ignored = true;
        if (result.unignored) ignored = false;
      }
      // A loaded manifest is always analyzed, even if a rule tries to hide it.
      if (ignored && !(i === parts.length - 1 && !directory && parts[i]!.toLowerCase() === 'skill.md')) return true;
      parent = candidate;
    }
    return false;
  };
}
