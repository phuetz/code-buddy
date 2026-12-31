import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureInstruction } from '../../src/config/codebuddyrules-capture.js';

describe('# instruction capture', () => {
  let dir: string;
  const file = () => path.join(dir, '.codebuddyrules');
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it.each([
    ['free text', 'Always answer in French.\nNever touch the vendor folder.\n'],
    ['Markdown', '# Rules\n\n- keep it short\n\n## Style: **strict**\n'],
    ['broken YAML', 'instructions:\n  - one\n bad: [\n'],
    ['a YAML list', '- one\n- two\n'],
    ['instructions that are not a list', 'instructions: be careful\n'],
  ])('leaves %s untouched', async (_label, content) => {
    fs.writeFileSync(file(), content);
    const message = await captureInstruction(dir, 'write tests');
    expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
    expect(message).toContain('left unchanged');
    expect(message).toContain('write tests');
  });

  it('adds to a mapping and keeps its comments and other keys', async () => {
    fs.writeFileSync(file(), '# team rules\ndescription: demo\ninstructions:\n  - one # why\n');
    await captureInstruction(dir, 'two');
    await captureInstruction(dir, 'two');
    const content = fs.readFileSync(file(), 'utf-8');
    expect(content).toContain('# team rules');
    expect(content).toContain('# why');
    expect(yaml.load(content)).toEqual({ description: 'demo', instructions: ['one', 'two'] });
  });

  it('creates the file when there is none', async () => {
    await captureInstruction(dir, 'first: with a colon');
    expect(yaml.load(fs.readFileSync(file(), 'utf-8'))).toEqual({ instructions: ['first: with a colon'] });
  });
});
