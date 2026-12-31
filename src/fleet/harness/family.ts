import harnessFamilyAliases from '../../config/data/harness-family-aliases.json' with { type: 'json' };

export interface ModelIdentity { agent: string; model?: string }
const CODEX = new Set(['sol', 'sol61', 'terra', 'terra-moyen', 'terra-max',
  'sol-auto', 'sol-libre', 'luna', 'astra']);
export function modelFamily(identity: ModelIdentity): string | undefined {
  const name = (identity.model?.split('/').pop() ?? identity.agent).toLowerCase();
  if (CODEX.has(name) || name.startsWith('gpt-')) return 'gpt';
  if (/^(claude|agy-opus|agy-sonnet)/.test(name)) return 'claude';
  if (name.startsWith('grok') || harnessFamilyAliases.grok.includes(name)) return 'grok';
  if (name === 'agy' || /^(gemini|agy-gemini|agy-flash)/.test(name)) return 'gemini';
  return ['deepseek', 'qwen', 'mistral', 'mimo'].find(f => name.startsWith(f));
}
export function requireIndependent(author: ModelIdentity, reviewer: ModelIdentity): void {
  const a = modelFamily(author), r = modelFamily(reviewer);
  if (!a || !r || a === r) throw new Error('H6 : familles identiques ou inconnues');
}
export function requireHarness(): void {
  if (process.env.CODEBUDDY_FLEET_HARNESS !== 'true') {
    throw new Error('Harnais désactivé : CODEBUDDY_FLEET_HARNESS=true requis');
  }
}
