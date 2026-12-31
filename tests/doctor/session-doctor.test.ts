import { describe, expect, it, vi } from 'vitest';
import {
  buildSessionDoctorLines,
  formatSessionDoctorReport,
  resolveOllamaTarget,
  runSessionDoctor,
  wrapDoctorText,
  type SessionDoctorInputs,
} from '../../src/doctor/session-doctor.js';
import { parseSessionCommandsConfig } from '../../src/config/session-commands.js';

const config = parseSessionCommandsConfig({});
// Valeur témoin (pas une vraie clé) : elle ne doit jamais apparaître dans le rapport.
const TEMOIN = 'valeur-temoin-a-masquer-0001';

function inputs(overrides: Partial<SessionDoctorInputs> = {}): SessionDoctorInputs {
  return {
    env: {},
    version: '9.9.9',
    node: { name: 'Node.js', status: 'ok', message: 'v22.0.0' },
    platform: 'linux x64 (noyau 6.0)',
    chatGptSignedIn: false,
    ollama: { baseUrl: 'http://127.0.0.1:11434', reachable: true, models: ['qwen3:4b', 'llama3.2:latest'] },
    paths: {
      userSettings: '/h/.codebuddy/user-settings.json', userSettingsExists: true,
      project: '/p/.codebuddy', projectExists: true,
      overlay: '/h/.codebuddy/session-commands.json', overlayExists: false,
    },
    profilePermissions: { name: 'Profile permissions', status: 'ok', message: 'privé' },
    permissionMode: 'default',
    mcp: { configured: 0, connected: [], tools: 0, warnings: [] },
    ...overrides,
  };
}

const byLabel = (lines: ReturnType<typeof buildSessionDoctorLines>, label: string) => lines.find((l) => l.label === label);

describe('buildSessionDoctorLines', () => {
  it('dit si une clé est présente par le nom de la variable, jamais par sa valeur', () => {
    const lines = buildSessionDoctorLines(inputs({ env: { OPENAI_API_KEY: TEMOIN }, currentProvider: 'openai', currentModel: 'gpt-x' }), config.doctor);
    const text = formatSessionDoctorReport(lines);
    expect(byLabel(lines, 'OpenAI')).toMatchObject({ status: 'ok', detail: 'clé présente (OPENAI_API_KEY), fournisseur en cours' });
    expect(text).not.toContain(TEMOIN);
    expect(text).not.toContain(TEMOIN.slice(0, 8));
    expect(byLabel(lines, 'Anthropic')?.detail).toContain('clé absente (facultative');
  });

  it('met en erreur la clé absente du fournisseur en cours, avec la correction', () => {
    const lines = buildSessionDoctorLines(inputs({ currentProvider: 'grok', currentModel: 'grok-code-fast-1' }), config.doctor);
    expect(byLabel(lines, 'xAI (Grok)')).toMatchObject({ status: 'error', fix: expect.stringContaining('GROK_API_KEY ou XAI_API_KEY') });
  });

  it('vérifie le modèle local dans la liste d’Ollama, y compris l’étiquette :latest implicite', () => {
    const ok = buildSessionDoctorLines(inputs({ currentProvider: 'ollama', currentModel: 'llama3.2' }), config.doctor);
    expect(byLabel(ok, 'Modèle')).toMatchObject({ status: 'ok', detail: 'llama3.2 installé dans Ollama' });
    const missing = buildSessionDoctorLines(inputs({ currentProvider: 'ollama', currentModel: 'mistral:7b' }), config.doctor);
    expect(byLabel(missing, 'Modèle')).toMatchObject({ status: 'error', fix: expect.stringContaining('ollama pull mistral:7b') });
  });

  it('classe Ollama selon l’usage : injoignable et utilisé = Erreur, sans aucun fournisseur = Attention, sinon OK', () => {
    const down = { baseUrl: 'http://127.0.0.1:11434', reachable: false, models: [], error: 'connexion refusée' };
    expect(byLabel(buildSessionDoctorLines(inputs({ ollama: down, currentProvider: 'ollama', currentModel: 'qwen3:4b' }), config.doctor), 'Ollama')?.status).toBe('error');
    expect(byLabel(buildSessionDoctorLines(inputs({ ollama: down }), config.doctor), 'Ollama')?.status).toBe('warn');
    expect(byLabel(buildSessionDoctorLines(inputs({ ollama: down, env: { GEMINI_API_KEY: TEMOIN } }), config.doctor), 'Ollama')?.status).toBe('ok');
  });

  it('limite les modèles listés à ollamaModelsShown', () => {
    const models = ['a', 'b', 'c', 'd', 'e', 'f'];
    const line = byLabel(buildSessionDoctorLines(inputs({ ollama: { baseUrl: 'http://o', reachable: true, models } }), config.doctor), 'Ollama');
    expect(line?.detail).toContain(`6 modèle(s) : ${models.slice(0, config.doctor.ollamaModelsShown).join(', ')}, +2`);
  });

  it('signale le mode sans confirmation, l’absence de réglages du projet et les serveurs MCP non connectés', () => {
    const lines = buildSessionDoctorLines(inputs({
      permissionMode: 'bypassPermissions',
      paths: { ...inputs().paths, projectExists: false },
      mcp: { configured: 2, connected: [], tools: 0, warnings: [] },
    }), config.doctor);
    expect(byLabel(lines, 'Mode de permission')?.status).toBe('warn');
    expect(byLabel(lines, 'Réglages du projet')).toMatchObject({ status: 'warn', fix: '/init pour préparer le projet' });
    expect(byLabel(lines, 'MCP')?.detail).toBe('2 serveur(s) configuré(s), aucun connecté');
    const connected = buildSessionDoctorLines(inputs({ mcp: { configured: 1, connected: ['fs'], tools: 3, warnings: [] } }), config.doctor);
    expect(byLabel(connected, 'MCP')).toMatchObject({ status: 'ok', detail: '1 connecté(s) sur 1 : fs (3 outils)' });
  });
});

describe('formatSessionDoctorReport', () => {
  it('affiche OK / Attention / Erreur, la correction sous la ligne et un bilan', () => {
    const text = formatSessionDoctorReport([
      { label: 'A', status: 'ok', detail: 'bien' },
      { label: 'Bbb', status: 'warn', detail: 'moyen', fix: 'faire X' },
      { label: 'C', status: 'error', detail: 'cassé', fix: 'faire Y' },
    ]);
    const lines = text.split('\n');
    expect(lines[0]).toBe('🩺 Diagnostic Code Buddy');
    expect(lines).toContain('  OK         A    bien');
    expect(lines).toContain('  Attention  Bbb  moyen');
    expect(lines).toContain(`${' '.repeat(2 + 9 + 2 + 3 + 2)}→ faire X`);
    expect(text).toContain('Bilan : 1 OK, 1 Attention, 1 Erreur.');
  });
});

describe('repli à la largeur du terminal', () => {
  const longPath = '/srv/equipe/qa/exemple-de-depot-assez-long/maison/.codebuddy/user-settings.json';
  const sample = buildSessionDoctorLines(inputs({
    paths: { ...inputs().paths, userSettings: longPath, projectExists: false },
    currentProvider: 'ollama', currentModel: 'qwen3:4b',
  }), config.doctor);

  it('coupe aux espaces, puis après un « / » pour les chemins', () => {
    expect(wrapDoctorText('un deux trois', 8)).toEqual(['un deux', 'trois']);
    const parts = wrapDoctorText(longPath, 30);
    expect(parts.join('')).toBe(longPath);
    expect(parts.every((p) => [...p].length <= 30)).toBe(true);
    expect(parts[0]).toBe('/srv/equipe/qa/');
  });

  it('à 75 colonnes, aucune ligne ne dépasse et les suites s’alignent sous le détail', () => {
    const text = formatSessionDoctorReport(sample, { width: 75, minDetailColumns: 24 });
    const lines = text.split('\n').filter((l) => !l.startsWith('Bilan'));
    expect(lines.every((l) => [...l].length <= 75)).toBe(true);
    const column = lines.find((l) => l.includes('Réglages utilisateur'))!.indexOf('/srv');
    const following = lines[lines.findIndex((l) => l.includes('Réglages utilisateur')) + 1]!;
    expect(following.slice(0, column).trim()).toBe('');
    expect(following[column]).not.toBe(' ');
    expect(text).toContain('→ /init pour préparer le projet');
    expect(text.replace(/\s+/g, '')).toContain(longPath);
  });

  it('trop étroit pour une colonne : le détail passe sous le libellé', () => {
    const text = formatSessionDoctorReport(sample, { width: 40, minDetailColumns: 24 });
    const lines = text.split('\n').filter((l) => !l.startsWith('Bilan'));
    expect(lines.every((l) => [...l].length <= 40)).toBe(true);
    expect(lines).toContain('  OK         Réglages utilisateur');
  });

  it('sans largeur, le rapport reste sur une ligne par vérification', () => {
    const line = formatSessionDoctorReport(sample).split('\n').find((l) => l.includes('Réglages utilisateur'));
    expect(line).toMatch(new RegExp(`Réglages utilisateur +${longPath.replace(/[.]/g, '\\.')}$`));
  });
});

describe('runSessionDoctor', () => {
  it('interroge Ollama par OLLAMA_HOST avec le délai configuré, sans lancer de processus', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), { status: 200 }));
    const { lines, text } = await runSessionDoctor({
      env: { OLLAMA_HOST: 'http://ollama.test:11434', ANTHROPIC_API_KEY: TEMOIN },
      currentProvider: 'ollama',
      currentModel: 'qwen3:4b',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      config,
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://ollama.test:11434/api/tags', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(byLabel(lines, 'Ollama')?.status).toBe('ok');
    expect(byLabel(lines, 'Modèle')?.status).toBe('ok');
    expect(byLabel(lines, 'Version')?.detail).toMatch(/^Code Buddy \d+\.\d+\.\d+/);
    expect(text).not.toContain(TEMOIN);
    const narrow = await runSessionDoctor({ env: {}, fetchImpl: fetchImpl as unknown as typeof fetch, config, columns: 80 });
    const width = 80 - config.doctor.messageGutterColumns;
    expect(narrow.text.split('\n').filter((l) => !l.startsWith('Bilan')).every((l) => [...l].length <= width)).toBe(true);
  });

  it('distingue une redirection Ollama refusée d’une panne réseau', async () => {
    const fetchImpl = vi.fn(async () => Response.redirect('https://outside.invalid', 308));
    const { lines } = await runSessionDoctor({ env: {}, currentProvider: 'ollama', currentModel: 'qwen3:4b', fetchImpl, config });
    expect(byLabel(lines, 'Ollama')).toMatchObject({ status: 'error', detail: expect.stringContaining('HTTP 308') });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('dit « connexion refusée » quand Ollama ne répond pas', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const { lines } = await runSessionDoctor({ env: {}, currentProvider: 'ollama', currentModel: 'qwen3:4b', fetchImpl: fetchImpl as unknown as typeof fetch, config });
    expect(byLabel(lines, 'Ollama')).toMatchObject({ status: 'error', detail: expect.stringContaining('connexion refusée') });
  });
});

describe('repli : terminaison quelle que soit la largeur (bloquant 1 de la relecture)', () => {
  const fixLine = [{ label: 'A', status: 'warn' as const, detail: 'x', fix: 'faire quelque chose' }];

  it('wrapDoctorText rend toujours des lignes non vides, même à 0, négatif ou NaN', () => {
    for (const width of [0, -5, Number.NaN, 0.4, 1]) {
      const out = wrapDoctorText('abc def/ghi', width);
      expect(out.join('')).toBe('abcdef/ghi');
      expect(out.every((l) => [...l].length === 1)).toBe(true);
    }
  });

  it('formatSessionDoctorReport se termine pour toute largeur de 1 à 60, avec ou sans minDetailColumns', () => {
    for (const minDetailColumns of [undefined, 1, 2]) {
      for (let width = 1; width <= 60; width += 1) {
        const text = formatSessionDoctorReport(fixLine, minDetailColumns === undefined ? { width } : { width, minDetailColumns });
        expect(text).toContain('Bilan');
        // Toutes les lettres de la correction restent présentes, dans l'ordre.
        expect(text.replace(/[\s→]/g, '')).toContain('fairequelquechose');
      }
    }
  });

  it('reproduction exacte de la relecture : largeur 17, puis 18 avec minDetailColumns 2', () => {
    expect(formatSessionDoctorReport(fixLine, { width: 17 })).toContain('faire');
    expect(formatSessionDoctorReport(fixLine, { width: 18, minDetailColumns: 2 })).toContain('Bilan');
  });

  it('une commande entre accents graves reste d’un seul tenant si elle tient sur la ligne', () => {
    // À 25 colonnes, un repli mot à mot donnait « aaaa `ollama pull » puis « qwen3:4b` ensuite ».
    const out = wrapDoctorText('aaaa `ollama pull qwen3:4b` ensuite', 25);
    expect(out).toEqual(['aaaa', '`ollama pull qwen3:4b`', 'ensuite']);
    expect(out.every((l) => (l.match(/`/g) ?? []).length % 2 === 0)).toBe(true);
  });
});

describe('Ollama de la session (bloquant 2 de la relecture)', () => {
  const doctor = config.doctor;

  it('reconnaît Ollama sur localhost:11434/v1 même quand le fournisseur est « custom »', () => {
    expect(resolveOllamaTarget({}, doctor, 'custom', 'http://localhost:11434/v1')).toEqual({ baseUrl: 'http://localhost:11434', sessionUsesOllama: true });
  });

  it('reconnaît un Ollama distant égal à OLLAMA_HOST, même sur un autre port', () => {
    const env = { OLLAMA_HOST: 'http://ollama-distant.test:8080' };
    expect(resolveOllamaTarget(env, doctor, 'custom', 'http://ollama-distant.test:8080/v1')).toEqual({ baseUrl: 'http://ollama-distant.test:8080', sessionUsesOllama: true });
    expect(resolveOllamaTarget({}, doctor, 'custom', 'http://192.0.2.10:11434/v1')).toEqual({ baseUrl: 'http://192.0.2.10:11434', sessionUsesOllama: true });
  });

  it('ne prend pas pour Ollama une API distante ou LM Studio', () => {
    expect(resolveOllamaTarget({}, doctor, 'openai', 'https://api.openai.com/v1')).toEqual({ baseUrl: 'http://127.0.0.1:11434', sessionUsesOllama: false });
    expect(resolveOllamaTarget({}, doctor, 'custom', 'http://localhost:1234/v1')).toEqual({ baseUrl: 'http://127.0.0.1:11434', sessionUsesOllama: false });
    expect(resolveOllamaTarget({}, doctor, 'ollama', undefined)).toEqual({ baseUrl: 'http://127.0.0.1:11434', sessionUsesOllama: true });
  });

  it('runSessionDoctor sonde l’URL de la session et met en Erreur un modèle absent, avec `ollama pull`', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }), { status: 200 }));
    const { lines, text } = await runSessionDoctor({
      env: {},
      currentProvider: 'custom',
      currentModel: 'qwen3:4b',
      currentBaseUrl: 'http://localhost:11434/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      config,
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://localhost:11434/api/tags', expect.anything());
    expect(byLabel(lines, 'Modèle')).toMatchObject({ status: 'error', fix: expect.stringContaining('ollama pull qwen3:4b') });
    expect(text).not.toContain('servi à distance');
  });

  it('Ollama de la session injoignable = Erreur, même avec une clé distante dans l’environnement', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const { lines } = await runSessionDoctor({
      env: { OPENAI_API_KEY: TEMOIN },
      currentProvider: 'custom',
      currentModel: 'qwen3:4b',
      currentBaseUrl: 'http://localhost:11434/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      config,
    });
    expect(byLabel(lines, 'Ollama')).toMatchObject({ status: 'error', detail: expect.stringContaining('http://localhost:11434') });
  });

  it('wrapMinDetailColumns à 1 dans la surcharge : le rapport se termine aux largeurs étroites', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }));
    const small = parseSessionCommandsConfig({ doctor: { wrapMinDetailColumns: 1 } });
    for (let columns = 40; columns <= 60; columns += 1) {
      const { text } = await runSessionDoctor({ env: {}, currentProvider: 'ollama', currentModel: 'qwen3:4b', fetchImpl: fetchImpl as unknown as typeof fetch, config: small, columns });
      expect(text).toContain('Bilan');
    }
  });

  it('runSessionDoctor : modèle installé sur l’Ollama distant de la session = OK « installé dans Ollama »', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), { status: 200 }));
    const { lines } = await runSessionDoctor({
      env: { OLLAMA_HOST: 'http://ollama-distant.test:11434' },
      currentProvider: 'custom',
      currentModel: 'qwen3:4b',
      currentBaseUrl: 'http://ollama-distant.test:11434/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      config,
    });
    expect(fetchImpl).toHaveBeenCalledWith('http://ollama-distant.test:11434/api/tags', expect.anything());
    expect(byLabel(lines, 'Modèle')).toMatchObject({ status: 'ok', detail: 'qwen3:4b installé dans Ollama' });
  });
});
