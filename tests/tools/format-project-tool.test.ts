import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { FormatProjectTool } from '../../src/tools/format-project-tool.js';

describe('FormatProjectTool', () => {
  let homeDir: string;
  let originalHome: string | undefined;
  let originalCodebuddyHome: string | undefined;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'home-'));
    originalHome = process.env.HOME;
    originalCodebuddyHome = process.env.CODEBUDDY_HOME;
    process.env.HOME = homeDir;
    process.env.CODEBUDDY_HOME = path.join(homeDir, '.codebuddy');
  });

  afterEach(async () => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalCodebuddyHome !== undefined) process.env.CODEBUDDY_HOME = originalCodebuddyHome;
    else delete process.env.CODEBUDDY_HOME;
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  it('runs project-local prettier check and lists reported files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'format-project-tool-'));
    const binDir = path.join(root, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, 'prettier'), '#!/usr/bin/env node\nconsole.log("Checking formatting...");\nconsole.log("[warn] bad.ts");\nprocess.exit(1);\n', { mode: 0o755 });
    // The tool looks for the shim, then runs the script of the package with node.
    await fs.writeFile(path.join(binDir, 'prettier.cmd'), '@echo off\r\necho Checking formatting...\r\necho [warn] bad.ts\r\nexit /b 1\r\n');
    await fs.mkdir(path.join(root, 'node_modules', 'prettier', 'bin'), { recursive: true });
    await fs.writeFile(path.join(root, 'node_modules', 'prettier', 'bin', 'prettier.cjs'), 'console.log("Checking formatting...");\nconsole.log("[warn] bad.ts");\nprocess.exit(1);\n');
    await fs.writeFile(path.join(root, 'node_modules', 'prettier', 'package.json'), '{"bin":"./bin/prettier.cjs"}');
    const result = await new FormatProjectTool().execute({ root });
    expect(result.success).toBe(false);
    expect(result.output).toContain('bad.ts');
    expect((result.data as { files: string[] }).files).toContain('bad.ts');
  });

  it('returns success false when prettier is absent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'format-project-tool-missing-'));
    const result = await new FormatProjectTool().execute({ root });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Prettier not found');
  });
});
