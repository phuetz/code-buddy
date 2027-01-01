import { vi } from 'vitest';
import { volumeCases } from './path-volume-cases.js';

vi.mock('node:os', async () => {
  const os = await vi.importActual<typeof import('node:os')>('node:os');
  const homedir = () => 'C:\\Users\\Alice';
  return { ...os, homedir, default: { ...os, homedir } };
});
vi.mock('node:path', async () => {
  const { win32 } = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...win32, default: win32 };
});
volumeCases('win32');
