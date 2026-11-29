import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectImageAnnotations } from './image-annotations.js';

// Archives have no index. Exclude only generated/private directories there;
// in a checkout, Git is the authority even for a tracked build directory.
const nul = String.fromCharCode(0);
const utf16leStrings = new RegExp(`(?:[ -~]${nul}){4,}`, 'gu');
const utf16beStrings = new RegExp(`(?:${nul}[ -~]){4,}`, 'gu');

const generated = new Set(['.git', 'node_modules', 'dist', 'coverage', '_qa', 'tmp', 'target', '.codeexplorer']);

function textEncoding(prefix: Buffer): 'utf-8' | 'utf-16le' | 'utf-16be' | null {
  if (prefix[0] === 0xff && prefix[1] === 0xfe) return 'utf-16le';
  if (prefix[0] === 0xfe && prefix[1] === 0xff) return 'utf-16be';
  if (!prefix.includes(0)) return 'utf-8';
  // UTF-16 sans BOM : distinguer les NUL alternés d'un véritable binaire.
  let pairs = 0;
  let impairs = 0;
  for (let index = 0; index < prefix.length; index++) {
    if (prefix[index] === 0) {
      if (index % 2) impairs++; else pairs++;
    }
  }
  if (prefix.length >= 4 && impairs > prefix.length / 4 && pairs < prefix.length / 16) return 'utf-16le';
  if (prefix.length >= 4 && pairs > prefix.length / 4 && impairs < prefix.length / 16) return 'utf-16be';
  return null;
}

/**
 * Vue texte + indicateur GPS. Le GPS reste un booléen : son nom de règle n'est
 * pas écrit en clair ici, pour ne pas devenir lui-même un motif du dépôt.
 */
export function readTrackedFileView(file: string): { text: string; gps: boolean } {
  const content = readFileSync(file);
  let extra: string[] = [];
  let gps = false;
  try {
    const annotations = inspectImageAnnotations(content);
    extra = annotations.texts;
    gps = annotations.gps;
  } catch {
    extra = [];
    gps = false;
  }
  return { text: trackedText(file, content, extra), gps };
}

/** Vue de contrôle : inclut les chaînes embarquées, même dans un exécutable. */
export function readTrackedTextFile(file: string): string {
  return readTrackedFileView(file).text;
}

function trackedText(file: string, content: Buffer, extra: string[]): string {
  const encoding = textEncoding(content.subarray(0, 8192));
  if (!content.includes(0)) return [content.toString('utf8'), ...extra].join('\n');
  const raw = content.toString('latin1');
  const views = encoding && encoding !== 'utf-8'
    ? [new TextDecoder(encoding).decode(content), ...(raw.match(/[\x20-\x7e]{4,}/gu) ?? [])]
    : /\.(?:[cm]?[jt]sx?|json|md|py|rs|sh|ya?ml|toml|txt)$/iu.test(file)
      ? [content.toString('utf8')]
      : (raw.match(/[\x20-\x7e]{4,}/gu) ?? []);
  // Rechercher directement les séquences de caractères UTF-16 dans les octets
  // couvre aussi les adresses impaires, sans décoder chaque média quatre fois.
  for (const match of raw.matchAll(utf16leStrings)) {
    views.push(Buffer.from(match[0], 'latin1').toString('utf16le'));
  }
  for (const match of raw.matchAll(utf16beStrings)) {
    views.push(Buffer.from(match[0], 'latin1').swap16().toString('utf16le'));
  }
  views.push(...extra);
  const primary = encoding && encoding !== 'utf-8' ? views[0] : undefined;
  return [...new Set(views)].filter((view) => !primary || view === primary || !primary.includes(view)).join('\n');
}

export function trackedTextFiles(root: string, scopes: string[] = []): string[] {
  let files: string[];
  if (existsSync(join(root, '.git'))) {
    files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...scopes], {
      cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    }).split('\0').filter(Boolean);
  } else {
    files = [];
    const walk = (relative: string): void => {
      for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!generated.has(entry.name)) walk(name);
        } else if (entry.isFile()) {
          files.push(name);
        }
      }
    };
    walk('');
    files = files.filter((file) => scopes.length === 0 || scopes.some((scope) => file.startsWith(scope)));
  }
  // Un NUL n'est pas une preuve d'absence de texte : ni les sources ni les
  // binaires suivis ne doivent échapper au contrôle.
  return [...new Set(files)].sort().filter((file) => {
    const full = join(root, file);
    return existsSync(full) && lstatSync(full).isFile();
  });
}
