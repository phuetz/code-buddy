import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const gateUrl = new URL('../../check-node-version.cjs', import.meta.url);
const rootPackageUrl = new URL('../../package.json', import.meta.url);
const coworkPackageUrl = new URL('../../cowork/package.json', import.meta.url);
const gateRequire = createRequire(gateUrl);

describe('installation runtime requirement (>=22.23.4)', () => {
  const gate = readFileSync(gateUrl, 'utf8');

  it('declares engines.node >=22.23.4 in root and cowork package.json', () => {
    const rootPkg = JSON.parse(readFileSync(rootPackageUrl, 'utf8')) as { engines?: { node?: string } };
    const coworkPkg = JSON.parse(readFileSync(coworkPackageUrl, 'utf8')) as { engines?: { node?: string } };
    expect(rootPkg.engines?.node).toBe('>=22.23.4');
    expect(coworkPkg.engines?.node).toBe('>=22.23.4');
  });

  it('keeps the bundled Node and public prerequisites aligned with the supported minimum', () => {
    const rootPkg = JSON.parse(readFileSync(rootPackageUrl, 'utf8')) as { engines: { node: string } };
    const minimum = rootPkg.engines.node.slice(2);
    const coworkPkg = JSON.parse(readFileSync(coworkPackageUrl, 'utf8')) as { engines: { node: string } };
    expect(coworkPkg.engines.node).toBe(`>=${minimum}`);

    for (const file of ['README.md', 'docs/getting-started.md', 'docs/install.md', 'check-node-version.cjs', 'src/cli-boot.ts']) {
      expect(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), file).toContain(minimum);
    }
    const downloader = readFileSync(new URL('../../cowork/scripts/download-node.js', import.meta.url), 'utf8');
    expect(downloader.match(/const NODE_VERSION = 'v([^']+)'/)?.[1]).toBe(minimum);
  });

  it.each(['18.19.1', '19.9.0', '20.0.0', '20.20.2', '21.7.3', '22.0.0', '22.12.0', '22.23.3'])(
    'rejects Node %s before dependencies load (with require)',
    version => {
      const write = vi.fn();
      const exit = vi.fn();
      runInNewContext(gate, {
        require: gateRequire,
        process: { versions: { node: version }, stderr: { write }, exit },
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(write).toHaveBeenCalledWith(
        expect.stringContaining(`Code Buddy requires Node.js >=22.23.4 (found ${version})`)
      );
    }
  );

  it.each(['22.23.4', '22.24.0', '23.0.0', '24.14.1', '24.22.1', '26.12.1'])(
    'accepts Node %s (with require)',
    version => {
      const write = vi.fn();
      const exit = vi.fn();
      runInNewContext(gate, {
        require: gateRequire,
        process: { versions: { node: version }, stderr: { write }, exit },
      });
      expect(exit).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  );

  it.each(['20.20.2', '22.0.0', '22.23.3'])(
    'rejects Node %s even when executed without require in the VM context',
    version => {
      const write = vi.fn();
      const exit = vi.fn();
      runInNewContext(gate, {
        process: { versions: { node: version }, stderr: { write }, exit },
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(write).toHaveBeenCalledWith(
        expect.stringContaining(`Code Buddy requires Node.js >=22.23.4 (found ${version})`)
      );
    }
  );

  it.each(['22.23.4', '23.0.0', '24.22.1'])(
    'accepts Node %s when executed without require in the VM context',
    version => {
      const write = vi.fn();
      const exit = vi.fn();
      runInNewContext(gate, {
        process: { versions: { node: version }, stderr: { write }, exit },
      });
      expect(exit).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  );
});
