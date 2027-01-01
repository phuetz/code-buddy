import path from 'node:path';

export function pathForPlatform(platform: NodeJS.Platform = process.platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function comparison(value: string, platform: NodeJS.Platform, key: (text: string) => string) {
  const paths = pathForPlatform(platform);
  const normalized = (name: string) => key(paths.normalize(name));
  const inside = (file: string, root: string) => {
    const a = normalized(file), b = normalized(root);
    return a === b || a.startsWith(b.endsWith(paths.sep) ? b : b + paths.sep);
  };
  return {
    get key() { return key(value); },
    same: (root: string) => normalized(value) === normalized(root),
    inside: (root: string) => inside(value, root),
    relativeTo(root: string): string | null {
      const file = paths.resolve(value), base = paths.resolve(root);
      if (!inside(file, base)) return null;
      // Preserve the original suffix even if NFC changes the prefix length.
      const segments = (name: string) => name.split(paths.sep).filter(Boolean);
      return segments(file).slice(segments(base).length).join('/');
    },
  };
}

/** For grants, exceptions and confinement. Supply native names (and, where
 * required, also check the lexical boundary). A missing suffix stays exact. */
export function exactPath(value: string, platform: NodeJS.Platform = process.platform) {
  return comparison(value, platform, text => text);
}

/** Only for adding restrictions. Never use a folded key as proof of identity. */
export function restrictionPath(value: string, platform: NodeJS.Platform = process.platform) {
  return comparison(value, platform, text => {
    if (platform === 'darwin') return text.normalize('NFC').toLowerCase();
    return platform === 'win32' ? text.toLowerCase() : text;
  });
}
