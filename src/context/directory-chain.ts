import path from 'node:path';

/** Directory chain from `root` to `target` (inclusive). */
export function getDirectoryChain(root: string, target: string, paths = path): string[] {
  const resolved = paths.resolve(target);
  const resolvedRoot = paths.resolve(root);
  const chain: string[] = [resolvedRoot];
  const rel = paths.relative(resolvedRoot, resolved);
  if (!rel || rel.startsWith('..') || paths.isAbsolute(rel)) return chain;
  let current = resolvedRoot;
  for (const seg of rel.split(paths.sep).filter(Boolean)) {
    current = paths.join(current, seg);
    chain.push(current);
  }
  return chain;
}
