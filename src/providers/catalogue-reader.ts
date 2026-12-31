import { t } from '../i18n/index.js';
export { isModelIdentifier } from '../config/model-identifier.js';

export const MAX_CATALOGUE_MODELS = 5000;

export async function readCatalogueBody(response: Response, limit = 4 * 1024 * 1024): Promise<unknown> {
  // Bound the body while streaming as well as when a Content-Length is supplied.
  if (Number(response.headers.get('content-length')) > limit) throw new Error(t('models.tooLarge'));
  const reader = response.body?.getReader();
  if (!reader) throw new Error(t('models.emptyCatalogue'));
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) throw new Error(t('models.tooLarge'));
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
