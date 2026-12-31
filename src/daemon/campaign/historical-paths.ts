import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Canonicalize existing ancestors, including symlinks to not-yet-created paths. */
export function canonicalDestination(value: string, links = 0): string {
  if (links > 40) throw new Error('CAMPAIGN_UNSAFE_DIRECTORY');
  const absolute = path.resolve(value);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(absolute); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.join(canonicalDestination(path.dirname(absolute), links), path.basename(absolute));
  }
  if (stat.isSymbolicLink()) return canonicalDestination(path.resolve(path.dirname(absolute), fs.readlinkSync(absolute)), links + 1);
  return fs.realpathSync(absolute);
}

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Check the whole destination before mkdir/locks/files. Historical markers
 * protect all campaigns, independently of the campaign currently being exported.
 * Explicit source roots also protect bundles whose markers have been removed.
 */
export function assertOutsideHistoricalTrees(destination: string, error: string, sourceRoots: readonly string[] = []): string {
  const target = canonicalDestination(destination);
  const shared = canonicalDestination(path.join(os.homedir(), 'Videos', 'Partage'));
  if (contains(shared, target)) throw new Error(error);
  for (const root of sourceRoots) {
    const source = canonicalDestination(root);
    if (contains(source, target) || contains(target, source)) throw new Error(error);
  }
  for (let ancestor = target; ; ancestor = path.dirname(ancestor)) {
    if (['FILE.json', 'etat.json', 'TERMINE.json', 'REPRISES.json'].some(name => fs.existsSync(path.join(ancestor, name)))) throw new Error(error);
    if (path.dirname(ancestor) === ancestor) break;
  }
  return target;
}
