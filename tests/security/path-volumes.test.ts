import { vi } from 'vitest';
import { volumeCases } from './path-volume-cases.js';

vi.mock('node:os', async () => {
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  const homedir = () => '/Users/Alice';
  return { ...os, homedir, default: { ...os, homedir } };
});
vi.mock('node:path', async () => {
  const { posix } = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...posix, default: posix };
});
volumeCases('darwin');
