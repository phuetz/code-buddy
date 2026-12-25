/**
 * Chasse aux bugs 2026-11-09 — zone fournisseurs.
 *
 * Le repli « lecture seule » vers ~/.codex/auth.json (fichier du Codex CLI)
 * ne doit pas laisser au Codex CLI un refresh token déjà dépensé par Code
 * Buddy : l'IdP fait tourner ce jeton à chaque usage, et un jeton réutilisé
 * donne `refresh_token_reused` (voir le commentaire de withRefreshLock).
 *
 * Invariant vérifié, indépendant du correctif choisi : aucun refresh token
 * envoyé à l'IdP par Code Buddy ne reste celui du fichier du Codex CLI.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let tmpHome: string;

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof os>('os');
  return { ...actual, homedir: () => tmpHome };
});

beforeEach(() => {
  tmpHome = makeTmpDir('cb-chasse-codex-cli-');
  // Le repli vers ~/.codex ne sert que le profil par défaut (~/.codebuddy), pas un CODEBUDDY_HOME distinct.
  vi.stubEnv('HOME', tmpHome);
  vi.stubEnv('USERPROFILE', tmpHome);
  vi.stubEnv('CODEBUDDY_HOME', undefined);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  removeTestDir(tmpHome);
});

describe('getChatGptAuth — repli sur ~/.codex/auth.json', () => {
  it('ne consomme pas le refresh token du Codex CLI en le laissant périmé dans son fichier', async () => {
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexAuthPath = path.join(codexDir, 'auth.json');
    fs.writeFileSync(codexAuthPath, JSON.stringify({
      tokens: { access_token: 'A', refresh_token: 'R-A', id_token: 'x.e30.y' },
      last_refresh: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    }));

    const sentRefreshTokens: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { refresh_token?: string };
      if (body.refresh_token) sentRefreshTokens.push(body.refresh_token);
      return new Response(
        JSON.stringify({ access_token: 'B', refresh_token: 'R-B' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const { getChatGptAuth, refreshChatGptAuth } = await import('../../src/providers/codex-oauth.js');
    const auth = await getChatGptAuth();
    expect(auth).not.toBeNull();
    expect(await refreshChatGptAuth()).toBeNull();
    expect(sentRefreshTokens).toEqual([]);

    const codexRefreshAfter = (JSON.parse(fs.readFileSync(codexAuthPath, 'utf8')) as {
      tokens: { refresh_token: string };
    }).tokens.refresh_token;

    // Le Codex CLI ne doit pas se retrouver avec un refresh token que Code
    // Buddy a déjà présenté à l'IdP.
    expect(
      sentRefreshTokens,
      `refresh token du Codex CLI resté dans ~/.codex/auth.json après usage par Code Buddy : ${codexRefreshAfter}`,
    ).not.toContain(codexRefreshAfter);
  });
});
