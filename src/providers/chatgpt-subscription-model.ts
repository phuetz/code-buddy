/** Shared offline classification used by routing, prices and capabilities. */
import { CHATGPT_SUBSCRIPTION_DATA, type SubscriptionRules } from '../config/chatgpt-subscription-data.js';

const matches = (rules: SubscriptionRules, model: string): boolean => {
  const normalized = model.trim().toLowerCase();
  return rules.exact.includes(normalized)
    || rules.prefixes.some(prefix => normalized.startsWith(prefix))
    || rules.contains.some(part => normalized.includes(part));
};

export function isChatGptSubscriptionModel(model: string): boolean {
  return !isRefusedByChatGpt(model) && matches(CHATGPT_SUBSCRIPTION_DATA.include, model);
}

/** Names the service really refused, or that cannot be its own. Any other one may have come out since. */
export function isRefusedByChatGpt(model: string): boolean {
  return matches(CHATGPT_SUBSCRIPTION_DATA.exclude, model);
}
