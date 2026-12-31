import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('M04 product metadata (license decisions remain separate)', () => {
  it('points Cowork at the same maintained repository as Code Buddy', () => {
    const core = JSON.parse(fs.readFileSync('../package.json', 'utf8'));
    const gui = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    expect(gui.homepage).toBe(core.homepage);
    expect(gui.repository).toEqual(core.repository);
    expect(gui.bugs).toEqual(core.bugs);
  });
  it('uses the existing private vulnerability reporting policy', () => {
    const policy = fs.readFileSync('SECURITY.md', 'utf8');
    expect(policy).not.toMatch(/opencowork/i);
    expect(policy).toContain('../SECURITY.md');
    expect(fs.existsSync('../SECURITY.md')).toBe(true);
  });
});
