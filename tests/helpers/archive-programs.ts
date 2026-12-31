import { spawnSync } from 'node:child_process';

// A bsdtar with built-in compression need not ship standalone decoders.
// The metadata pipeline for xz and bzip2 requires them before extraction.
export function missingCompressor(format: string): string | undefined {
  const name = format === 'tar.xz' ? 'xz' : format === 'tar.bz2' ? 'bzip2' : undefined;
  if (!name) return;
  const probe = spawnSync(name, ['--version'], { stdio: 'ignore', windowsHide: true });
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return `Missing ${name} executable on PATH`;
}
