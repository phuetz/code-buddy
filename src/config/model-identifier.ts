export const MAX_MODEL_ID_LENGTH = 512;

export function isModelIdentifier(id: unknown): id is string {
  return typeof id === 'string' && Boolean(id.trim()) && id.length <= MAX_MODEL_ID_LENGTH
    && !Array.from(id).some(char => char.charCodeAt(0) < 32 || (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159)
      || char === '\u2028' || char === '\u2029');
}
