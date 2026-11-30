/** Read-only catalogue transport shared by provider models, fleet and models refresh. */
export interface ModelDiscoveryTarget {
  provider: string;
  baseURL: string;
  apiKey?: string;
  timeoutMs?: number;
}

export interface ProviderDiscoveredModel {
  id: string;
  capabilities?: string[];
}

export function normalizeDiscoveryURL(raw: string): string {
  const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Catalogue URL must be HTTP(S), without credentials, query or fragment');
  }
  if (url.pathname === '/') url.pathname = '/v1';
  return url.toString().replace(/\/+$/, '').replace(/\/models$/i, '');
}

export function isModelIdentifier(id: unknown): id is string {
  return typeof id === 'string' && Boolean(id.trim()) && id.length <= 512
    && !Array.from(id).some(char => char.charCodeAt(0) < 32);
}

export async function discoverProviderModels(target: ModelDiscoveryTarget): Promise<string[]> {
  return (await discoverProviderModelDetails(target)).map(model => model.id);
}

export async function discoverProviderModelDetails(target: ModelDiscoveryTarget): Promise<ProviderDiscoveredModel[]> {
  const base = normalizeDiscoveryURL(target.baseURL);
  const ollama = target.provider === 'ollama';
  const url = ollama
    ? `${base.replace(/\/v1$/i, '')}/api/tags`
    : `${base}/models`;
  const response = await fetch(url, {
    method: 'GET',
    headers: target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {},
    signal: AbortSignal.timeout(target.timeoutMs ?? 5000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Model discovery HTTP ${response.status}`);
  // Bound the body while streaming as well as when a Content-Length is supplied.
  const limit = 4 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > limit) throw new Error('Model catalogue too large');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty model catalogue');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) throw new Error('Model catalogue too large');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid model catalogue');
  const rows = (parsed as Record<string, unknown>)[ollama ? 'models' : 'data'];
  if (!Array.isArray(rows)) throw new Error('Invalid model catalogue schema');
  const models = new Map<string, ProviderDiscoveredModel>();
  for (const row of rows as unknown[]) {
    const entry = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    const id = entry[ollama ? 'name' : 'id'];
    if (!isModelIdentifier(id)) throw new Error('Invalid model identifier');
    const raw = ollama ? entry.capabilities : undefined;
    if (raw !== undefined && (!Array.isArray(raw) || raw.length > 64 || !raw.every(isModelIdentifier))) {
      throw new Error('Invalid model capabilities');
    }
    if (!models.has(id.trim())) models.set(id.trim(), {
      id: id.trim(),
      ...(Array.isArray(raw) ? { capabilities: raw.map(value => String(value).trim().toLowerCase()) } : {}),
    });
  }
  return [...models.values()];
}
