/**
 * Optional peer dependencies.
 *
 * A package declared in `peerDependencies` with `peerDependenciesMeta.optional`
 * is not installed by npm alongside Code Buddy. Its loader must turn the
 * absence of that package into an actionable install message, without hiding
 * a module that is missing INSIDE an installed package (that stays a real
 * error, re-thrown unchanged).
 */

export interface OptionalPeerSpec {
  /** npm package name, exactly as imported. */
  packageName: string;
  /** Feature that needs it, for the message. */
  feature: string;
  /** Version range to install (the peer range of package.json). */
  versionRange: string;
  /** Extra sentence appended to the message (runtime requirements, caveats). */
  note?: string;
}

export class OptionalPeerMissingError extends Error {
  readonly packageName: string;
  readonly installCommand: string;

  constructor(spec: OptionalPeerSpec, cause?: unknown) {
    const target = `${spec.packageName}@${spec.versionRange}`;
    const installCommand = `npm install -g "${target}"`;
    super(
      `Optional package '${spec.packageName}' is not installed. ${spec.feature} needs it: ` +
        `${installCommand} (global Code Buddy install) or npm install "${target}" (local install).` +
        (spec.note ? ` ${spec.note}` : '')
    );
    this.name = 'OptionalPeerMissingError';
    this.packageName = spec.packageName;
    this.installCommand = installCommand;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * True only when the module that could not be resolved is `packageName`
 * itself — not a dependency or a file inside it.
 *
 * Node ESM: `Cannot find package 'x' imported from …` (ERR_MODULE_NOT_FOUND).
 * Node CJS: `Cannot find module 'x'` (MODULE_NOT_FOUND).
 */
export function isMissingPackageError(error: unknown, packageName: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  if (typeof message !== 'string') return false;
  return (
    message.includes(`Cannot find package '${packageName}'`) ||
    message.includes(`Cannot find module '${packageName}'`)
  );
}

/**
 * Runs `load` (a literal `import('<package>')`, kept at the call site so types
 * and test mocks follow the specifier) and maps the absence of the package to
 * {@link OptionalPeerMissingError}.
 */
export async function importOptionalPeer<T>(
  spec: OptionalPeerSpec,
  load: () => Promise<T>
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (isMissingPackageError(error, spec.packageName)) {
      throw new OptionalPeerMissingError(spec, error);
    }
    throw error;
  }
}

/** Stagehand 3.x drives the browser operator and the Browserbase smoke run. */
export const STAGEHAND_PEER: OptionalPeerSpec = {
  packageName: '@browserbasehq/stagehand',
  feature: 'The browser operator (Stagehand)',
  versionRange: '^3.6.0',
  note:
    'Stagehand 3 requires Node ^20.19.0 or >=22.12.0, and its AI SDK dependencies install undici 5, ' +
    'reported by npm audit (high) until Stagehand ships a fixed 3.x.',
};

/** PptxGenJS writes the PPTX output of the document generator. */
export const PPTXGENJS_PEER: OptionalPeerSpec = {
  packageName: 'pptxgenjs',
  feature: 'PPTX document generation',
  versionRange: '^4.0.1',
  note: 'PptxGenJS 4.0.1 declares image-size 1.x (reported by npm audit, high) but never loads it at runtime.',
};
