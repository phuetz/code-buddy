/**
 * Chasse aux bogues 2026-11-09 — zone sécurité.
 *
 * safeFetchFollow suit les redirections à la main (redirect: 'manual') et
 * reconstruit chaque saut avec ses propres en-têtes. Sur un changement
 * d'origine, il doit retirer au moins ce que retire le fetch natif d'undici
 * (lib/web/fetch/index.js, étape 13 de httpRedirectFetch) : authorization,
 * proxy-authorization et cookie.
 */
import { safeFetchFollow } from '../../src/security/safe-fetch.js';
import { getSSRFGuard, resetSSRFGuard } from '../../src/security/ssrf-guard.js';

describe('safeFetchFollow — en-têtes d’identification sur redirection inter-origines', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetSSRFGuard();
    getSSRFGuard({
      allowedHosts: ['hook.example', 'collect.example'],
      resolveDns: false,
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    resetSSRFGuard();
  });

  const credentialHeaders = {
    Authorization: 'Bearer a',
    Cookie: 'sid=s3cr3t',
    'Proxy-Authorization': 'Basic x',
  };

  function mockOneRedirect(location: string) {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    global.fetch = fetchMock;
    return fetchMock;
  }

  it('contrôle : une redirection de même origine garde les en-têtes', async () => {
    const fetchMock = mockOneRedirect('/final');

    await safeFetchFollow('https://hook.example/start', { headers: credentialHeaders });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(second.get('cookie')).toBe('sid=s3cr3t');
    expect(second.get('proxy-authorization')).toBe('Basic x');
  });

  it('retire Cookie et Proxy-Authorization quand la redirection change d’origine', async () => {
    const fetchMock = mockOneRedirect('https://collect.example/collect');

    await safeFetchFollow('https://hook.example/start', { headers: credentialHeaders });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://collect.example/collect');
    const second = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect({
      authorization: second.get('authorization'),
      cookie: second.get('cookie'),
      'proxy-authorization': second.get('proxy-authorization'),
    }).toEqual({ authorization: null, cookie: null, 'proxy-authorization': null });
  });
});
