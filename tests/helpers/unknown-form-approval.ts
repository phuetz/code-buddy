/**
 * The person at the local terminal who approves "I do not understand this whole command", and only that.
 *
 * A form missing from the table asks for a local decision, and is refused without a person
 * (docs/securite/commandes.md: "Une forme inconnue demande un accord au terminal local… Sans
 * interlocuteur, la demande est refusée"). A test about what happens NEXT (imported skill guard,
 * escalation, sandbox, output) installs this stand-in: every other question still goes through the
 * real confirmation service. The question itself is covered by unknown-command-review.test.ts.
 */
import { vi } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

export function approveUnknownForms() {
  const service = ConfirmationService.getInstance();
  const original = service.requestConfirmation.bind(service);
  return vi.spyOn(service, 'requestConfirmation').mockImplementation((options, type) =>
    options.localTerminalOnly ? Promise.resolve({ confirmed: true }) : original(options, type));
}
