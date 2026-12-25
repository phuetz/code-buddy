/**
 * Limits used when nothing describes a model, from `data/model-limits.json`.
 * They are cautious on purpose: a limit announced by the provider or set by the
 * user (`models/model-capabilities.json`) always comes first.
 */
import limits from './data/model-limits.json' with { type: 'json' };

/** A model no source describes. */
export const UNKNOWN_MODEL_LIMITS: Readonly<typeof limits.unknownModel> = limits.unknownModel;

/** Entry of an inventory without any figure. */
export const SMALL_MODEL_LIMITS: Readonly<typeof limits.smallModel> = limits.smallModel;

/** Output kept for the answer when a conversation moves to another provider. */
export const HANDOFF_OUTPUT_TOKENS: number = limits.handoffOutputTokens;

/** Budget of a conversation whose model is not known yet. */
export const CONVERSATION_WINDOW: number = limits.conversationWindow;

/** Upper bounds for untrusted catalogue responses. */
export const CATALOGUE_MAXIMUM = limits.catalogueMaximum;
