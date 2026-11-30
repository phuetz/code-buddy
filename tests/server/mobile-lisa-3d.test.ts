import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mobilePwaRouter, MOBILE_PWA_CSP } from '../../src/server/mobile/index.js';
import { isMobileLisa3dEnabled } from '../../src/server/mobile/lisa-3d.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const legacy = (name: string) => readFileSync(path.join(root, 'src/server/mobile/assets', name), 'utf8');
const local = (name: string) => readFileSync(path.join(root, 'src/server/mobile/lisa-3d', name));
// Exact byte identity, compared by length and SHA-256: toEqual on a 750 KB Buffer walks it
// byte by byte (about 1.3 s per comparison, 4 s for the viewer test), the cost that made
// the test exceed its 20 s under load (G3).
const fingerprint = (bytes: Buffer) => ({ length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

describe('Lisa 3D mobile — isolation and shipped assets', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    const app = express();
    app.use('/__codebuddy__/mobile', mobilePwaRouter);
    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    // G3 : client fetch et serveur partagent ce processus. Quand il est privé de CPU, le
    // délai keep-alive du serveur (5 s) peut expirer pendant que fetch réutilise la même
    // socket : « fetch failed », cause ECONNRESET. À 0, le serveur ne ferme plus une
    // connexion inactive ; seul le client décide de la réutiliser ou de la fermer.
    server.keepAliveTimeout = 0;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    url = `http://127.0.0.1:${address.port}/__codebuddy__/mobile`;
  });
  afterAll(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  afterEach(() => vi.unstubAllEnvs());

  it('requires the exact opt-in value', () => {
    expect(isMobileLisa3dEnabled({})).toBe(false);
    for (const value of ['false', '1', 'TRUE', '']) expect(isMobileLisa3dEnabled({ CODEBUDDY_MOBILE_LISA_3D: value })).toBe(false);
    expect(isMobileLisa3dEnabled({ CODEBUDDY_MOBILE_LISA_3D: 'true' })).toBe(true);
  });

  it('serves byte-identical legacy HTML, JS, CSS, SW and CSP without the flag', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_LISA_3D', 'false');
    for (const [endpoint, file] of [['/', 'index.html'], ['/assets/index.html', 'index.html'], ['/assets/app.js', 'app.js'], ['/assets/styles.css', 'styles.css'], ['/sw.js', 'sw.js']]) {
      const response = await fetch(url + endpoint);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(legacy(file!));
      if (file === 'index.html') {
        // Baseline e6c4eda830: only the root shell sets CSP. /assets/index.html
        // is served by express.static, without the shell-specific header.
        expect(response.headers.get('content-security-policy')).toBe(endpoint === '/' ? MOBILE_PWA_CSP : null);
      }
    }
  });

  it('does not expose any 3D asset when the flag is off', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_LISA_3D', 'false');
    for (const name of ['bootstrap.js', 'viewer.bundle.js', 'styles.css', 'lisa-mobile.glb']) {
      const response = await fetch(`${url}/lisa-3d/${name}`);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect((await fetch(`${url}/assets/lisa-3d/${name}`)).status).toBe(404);
    }
  });

  it('adds only local opt-in assets with narrow WASM CSP and no cached HTML', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_LISA_3D', 'true');
    for (const endpoint of ['/', '/assets/index.html']) {
      const response = await fetch(url + endpoint);
      const html = await response.text();
      expect(html).toContain('/lisa-3d/bootstrap.js');
      expect(html).toContain('/lisa-3d/styles.css');
      expect(html).not.toContain('viewer.bundle.js');
      expect(html).not.toContain('lisa-mobile.glb');
      expect(response.headers.get('content-security-policy')).toContain("script-src 'self' 'wasm-unsafe-eval'");
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    const worker = await (await fetch(url + '/sw.js')).text();
    expect(worker).toContain("mobilePath.includes('/lisa-3d/')");
    const precache = worker.split('const ASSETS_TO_CACHE = [')[1]!.split('];')[0]!;
    expect(precache).not.toContain("'/__codebuddy__/mobile/',");
    expect(precache).not.toContain('index.html');
  });

  it('serves only public 3D files and the exact bundled model bytes', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_LISA_3D', 'true');
    const response = await fetch(url + '/lisa-3d/lisa-mobile.glb');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('model/gltf-binary');
    expect(fingerprint(Buffer.from(await response.arrayBuffer()))).toEqual(fingerprint(local('lisa-mobile.glb')));
    for (const name of ['viewer.js', '.hidden', 'package.json', 'missing.glb', '%2e%2e%2findex.ts']) {
      expect((await fetch(`${url}/lisa-3d/${name}`)).status).toBe(404);
    }
  });

  it('ships a compressed embedded, skinned, animated model with facial morphs and no workstation data', () => {
    const bytes = local('lisa-mobile.glb');
    expect(bytes.readUInt32LE(0)).toBe(0x46546c67);
    expect(bytes.length).toBeLessThan(300_000);
    const jsonText = bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString('utf8');
    const gltf = JSON.parse(jsonText);
    expect(jsonText).not.toMatch(/\/home\/|\/data\/|https?:|file:/);
    expect(gltf.extensionsRequired).toContain('EXT_meshopt_compression');
    expect(gltf.images).toHaveLength(1);
    expect(gltf.images[0].uri).toBeUndefined();
    expect(gltf.skins).toHaveLength(1);
    expect(gltf.skins[0].joints).toHaveLength(19);
    expect(gltf.animations).toHaveLength(1);
    expect(gltf.meshes[0].extras.targetNames).toEqual(['mouthOpen', 'blink']);
    expect(gltf.meshes[0].primitives[0].targets).toHaveLength(2);
    const manifest = JSON.parse(local('lisa-mobile.json').toString('utf8'));
    expect(manifest.outputSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(manifest.styleDValidated).toBe(false);
    expect(manifest.triangles).toBe(13290);
  });

  it('ships the actual MIT runtime notices', () => {
    const notices = local('LICENSES.txt').toString('utf8');
    expect(notices).toContain('three 0.186.1 — MIT');
    expect(notices).toContain('meshoptimizer 1.1.0 — MIT');
    expect(notices).toContain('Permission is hereby granted');
  });

  it('negotiates the local compressed viewer without changing its decoded bytes', async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_LISA_3D', 'true');
    for (const encoding of ['br', 'gzip', 'identity']) {
      const response = await fetch(url + '/lisa-3d/viewer.bundle.js', { headers: { 'Accept-Encoding': encoding } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('javascript');
      expect(response.headers.get('content-encoding')).toBe(encoding === 'identity' ? null : encoding);
      expect(response.headers.get('vary')).toContain('Accept-Encoding');
      expect(fingerprint(Buffer.from(await response.arrayBuffer()))).toEqual(fingerprint(local('viewer.bundle.js')));
    }
  });
});
