import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

it('loads explicit user capabilities before qualifying the desktop pilot', () => {
  const home = mkdtempSync(join(tmpdir(), 'cb-cu-pilot-'));
  const config = join(home, 'config.toml');
  const trace = join(home, 'profile.json');
  writeFileSync(config, '[models.qa-vision-model]\nvision = true\ntools = true\nmax_context_tokens = 32768\n');
  try {
    const result = spawnSync(process.execPath, [
      'node_modules/tsx/dist/cli.mjs', 'scripts/qa/computer-use-pilot.mjs', process.cwd(), '--help',
    ], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), NO_COLOR: '1',
        CODEBUDDY_CONFIG: config, GROK_MODEL: 'qa-vision-model',
        CODEBUDDY_QA_DESKTOP_MODEL_PROFILE: 'true', CODEBUDDY_QA_MODEL_PROFILE_TRACE: trace },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(trace, 'utf8'))).toMatchObject({
      model: 'qa-vision-model', supportsVision: true, supportsToolCalls: true,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 35000);
