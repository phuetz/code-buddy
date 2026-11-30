import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import {
  importOptionalPeer,
  isMissingPackageError,
  OptionalPeerMissingError,
  PPTXGENJS_PEER,
  STAGEHAND_PEER,
} from '../../src/utils/optional-peer.js';
import { generateDocument } from '../../src/tools/document-generator.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

interface CapturedError {
  code?: string;
  message: string;
}

const ABSENT_PEER_FIXTURE = '@codebuddy-test/optional-peer-absent-fixture';

/**
 * Real Node resolution errors, captured in a child process: the matcher must
 * follow what Node actually prints, not an assumed wording.
 */
function captureImportError(cwd: string, specifier: string): CapturedError {
  const script =
    `import(${JSON.stringify(specifier)})` +
    '.then(() => console.log(JSON.stringify({ message: "loaded" })))' +
    '.catch((e) => console.log(JSON.stringify({ code: e.code, message: e.message })));';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
  });
  return JSON.parse(result.stdout.trim()) as CapturedError;
}

function captureRequireError(cwd: string, specifier: string): CapturedError {
  const script =
    `try { require(${JSON.stringify(specifier)}); console.log(JSON.stringify({ message: "loaded" })); }` +
    ' catch (e) { console.log(JSON.stringify({ code: e.code, message: e.message })); }';
  const result = spawnSync(process.execPath, ['-e', script], { cwd, encoding: 'utf8' });
  return JSON.parse(result.stdout.trim()) as CapturedError;
}

describe('optional peer loader', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) removeTestDir(dir);
  });

  function makeProject(): string {
    const dir = makeTmpDir('codebuddy-optional-peer-');
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      '{"name":"probe","version":"1.0.0","type":"module"}\n'
    );
    return dir;
  }

  it('recognises the real Node errors for an absent package (ESM and CJS)', () => {
    const dir = makeProject();
    const esm = captureImportError(dir, ABSENT_PEER_FIXTURE);
    const cjs = captureRequireError(dir, ABSENT_PEER_FIXTURE);

    expect(esm.code).toBe('ERR_MODULE_NOT_FOUND');
    expect(isMissingPackageError(esm, ABSENT_PEER_FIXTURE)).toBe(true);
    expect(cjs.code).toBe('MODULE_NOT_FOUND');
    expect(isMissingPackageError(cjs, ABSENT_PEER_FIXTURE)).toBe(true);
  });

  it('does not mask a module missing inside an installed package', () => {
    const dir = makeProject();
    const pkgDir = path.join(dir, 'node_modules', 'fake-peer');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      '{"name":"fake-peer","version":"1.0.0","type":"module","exports":"./index.js"}\n'
    );
    fs.writeFileSync(path.join(pkgDir, 'index.js'), "export * from 'absent-inner-dependency';\n");

    const inner = captureImportError(dir, 'fake-peer');

    expect(inner.code).toBe('ERR_MODULE_NOT_FOUND');
    expect(inner.message).toContain('absent-inner-dependency');
    expect(isMissingPackageError(inner, 'fake-peer')).toBe(false);
    expect(isMissingPackageError(inner, 'absent-inner-dependency')).toBe(true);
  });

  it('maps only the absent package to an install message', async () => {
    const dir = makeProject();
    const captured = captureImportError(dir, ABSENT_PEER_FIXTURE);
    const absent = Object.assign(new Error(captured.message.replace(ABSENT_PEER_FIXTURE, 'pptxgenjs')), {
      code: 'ERR_MODULE_NOT_FOUND',
    });

    const missing = await importOptionalPeer(PPTXGENJS_PEER, () => Promise.reject(absent)).catch(
      (e: unknown) => e
    );
    expect(missing).toBeInstanceOf(OptionalPeerMissingError);
    expect((missing as Error).message).toContain('npm install -g "pptxgenjs@^4.0.1"');
    expect((missing as OptionalPeerMissingError).installCommand).toBe(
      'npm install -g "pptxgenjs@^4.0.1"'
    );
    expect((missing as Error & { cause?: unknown }).cause).toBe(absent);

    const unrelated = Object.assign(
      new Error("Cannot find package 'ai' imported from /x/stagehand/index.js"),
      {
        code: 'ERR_MODULE_NOT_FOUND',
      }
    );
    await expect(importOptionalPeer(STAGEHAND_PEER, () => Promise.reject(unrelated))).rejects.toBe(
      unrelated
    );

    const runtime = new TypeError('boom');
    await expect(importOptionalPeer(STAGEHAND_PEER, () => Promise.reject(runtime))).rejects.toBe(
      runtime
    );

    await expect(importOptionalPeer(STAGEHAND_PEER, async () => ({ ok: 1 }))).resolves.toEqual({
      ok: 1,
    });
  });

  it('keeps the peer ranges in step with package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      peerDependenciesMeta: Record<string, { optional?: boolean }>;
    };
    for (const peer of [STAGEHAND_PEER, PPTXGENJS_PEER]) {
      expect(pkg.peerDependencies[peer.packageName]).toBe(peer.versionRange);
      expect(pkg.peerDependenciesMeta[peer.packageName]?.optional).toBe(true);
      expect(pkg.dependencies[peer.packageName]).toBeUndefined();
    }
  });
});

describe('document generator PPTX with the optional peer installed', () => {
  it('writes a real PPTX through pptxgenjs', async () => {
    const { default: AdmZip } = await import('adm-zip');
    const dir = makeTmpDir('codebuddy-pptx-peer-');
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: dir });
    try {
      const outputPath = path.join(dir, 'deck.pptx');
      const result = await generateDocument({
        type: 'pptx',
        title: 'Deck title',
        outputPath,
        content: '# First section\n- point one\n- point two\n',
      });

      expect(result.success).toBe(true);
      const zip = new AdmZip(outputPath);
      const slide2 = zip.readAsText('ppt/slides/slide2.xml');
      expect(zip.readAsText('ppt/slides/slide1.xml')).toContain('Deck title');
      expect(slide2).toContain('First section');
      expect(slide2).toContain('point two');
    } finally {
      resetWorkspaceIsolation();
      removeTestDir(dir);
    }
  });
});
