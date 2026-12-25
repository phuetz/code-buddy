import type { CodeBuddyClient } from '../codebuddy/client.js';
import { createRequiredAuxiliaryClient, xaiKeySettings } from '../providers/auxiliary-llm.js';

/** Client of the LSP server. An `apiKey` of the editor is an xAI key; without it, the configured provider. */
export function createLspClient(settings: { apiKey?: string; model?: string }): CodeBuddyClient {
  return createRequiredAuxiliaryClient('lsp', {
    purpose: 'the LSP server',
    ownRoleOnly: true,
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.apiKey ? { settings: xaiKeySettings(settings.apiKey) } : {}),
  });
}
