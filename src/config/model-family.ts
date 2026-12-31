/** Nearest relative of a model that nobody describes: same family, same provider. */

interface ParsedModel {
  family: string;
  version: number[];
}

/** `gpt-6.3-astra` → family `gpt astra`, version 6.3. Dates and channel words are not a version. */
export function parseModelFamily(id: string): ParsedModel {
  const bare = id.slice(id.lastIndexOf('/') + 1).toLowerCase().replace(/:.*$/, '');
  const family: string[] = [];
  const version: number[] = [];
  for (const token of bare.split(/[-_\s]+/)) {
    if (!token || /^(?:latest|preview|exp|beta)$/.test(token) || /^\d{6,8}$/.test(token)) continue;
    const glued = /^([a-z]+)(\d+(?:\.\d+)*)$/.exec(token);
    if (/^v?\d+(?:\.\d+)*$/.test(token)) version.push(...token.replace(/^v/, '').split('.').map(Number));
    else if (glued) {
      family.push(glued[1]!);
      version.push(...glued[2]!.split('.').map(Number));
    } else family.push(token);
  }
  return { family: family.join(' '), version };
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The closest older model of the same family. */
export function findNearestRelative<T extends { id: string }>(model: string, candidates: readonly T[]): T | undefined {
  const wanted = parseModelFamily(model);
  if (!wanted.family || wanted.version.length === 0) return undefined;
  const relatives = candidates
    .map(candidate => ({ candidate, ...parseModelFamily(candidate.id) }))
    .filter(entry => entry.family === wanted.family && entry.version.length > 0
      && entry.candidate.id.toLowerCase() !== model.toLowerCase())
    .sort((a, b) => compareVersions(a.version, b.version));
  const older = relatives.filter(entry => compareVersions(entry.version, wanted.version) <= 0);
  return older.at(-1)?.candidate;
}
