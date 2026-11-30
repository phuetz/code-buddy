/** Shared offline classification used by routing, prices and capabilities. */
import { CHATGPT_SUBSCRIPTION_DATA, type SubscriptionRules } from '../config/chatgpt-subscription-data.js';

export function isChatGptSubscriptionModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  const matches = (rules: SubscriptionRules): boolean => rules.exact.includes(normalized)
    || rules.prefixes.some(prefix => normalized.startsWith(prefix))
    || rules.contains.some(part => normalized.includes(part));
  return !matches(CHATGPT_SUBSCRIPTION_DATA.exclude) && matches(CHATGPT_SUBSCRIPTION_DATA.include);
}
