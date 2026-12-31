import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openBrowser } from '../../src/mcp/mcp-oauth.js';

describe.skipIf(process.platform !== 'linux')('opening the OAuth page', () => {
  const originalPath = process.env.PATH;
  let dir: string | undefined;
  afterEach(() => {
    process.env.PATH = originalPath;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('hands the address over as written, with no shell reading it', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-url-'));
    const received = path.join(dir, 'received');
    fs.writeFileSync(path.join(dir, 'xdg-open'), `#!/bin/sh\nprintf %s "$1" > '${received}'\n`, { mode: 0o755 });
    process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
    const url = `https://auth.example.com/authorize?state=$(id>${path.join(dir, 'ran')})&x=$HOME`;

    await openBrowser(url);

    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
    expect(fs.readFileSync(received, 'utf8')).toBe(url);
  });
});
