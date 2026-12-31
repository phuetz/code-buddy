/**
 * Confirmation questions for a command that runs without the interactive interface. Nothing else
 * would show them there: the request would wait for an answer that nobody can give, and the
 * process would end in silence.
 */

import type { ConfirmationOptions, ConfirmationService } from '../utils/confirmation-service.js';

export interface TerminalConfirmations {
  /** Close the question on screen, or only if it is this one. */
  close(requestId?: string): void;
  dispose(): void;
}

/** Ask in this terminal, unless there is none or another interface already does. */
export function answerInTerminal(service: ConfirmationService): TerminalConfirmations {
  let readline: import('node:readline/promises').Interface | undefined;
  let displayed: string | undefined;
  const close = (requestId?: string): void => {
    if (requestId !== undefined && requestId !== displayed) return;
    readline?.close();
    readline = undefined;
    displayed = undefined;
  };
  const ask = (options: ConfirmationOptions): void => {
    void (async () => {
      try {
        const { createInterface } = await import('node:readline/promises');
        readline = createInterface({ input: process.stdin, output: process.stderr });
        displayed = options.requestId;
        process.stderr.write(`${JSON.stringify({ operation: options.operation, target: options.filename,
          preview: options.diffPreview ?? options.content })}\n`);
        const answer = await readline.question('Approve this operation? [y/N] ');
        service.confirmOperation(/^(y|yes|o|oui)$/i.test(answer.trim()), false, options.requestId);
      } catch {
        service.rejectOperation('Approval input closed', options.requestId);
      } finally {
        close(options.requestId);
      }
    })();
  };
  const listening = Boolean(process.stdin.isTTY) && service.listenerCount('confirmation-requested') === 0;
  if (listening) service.on('confirmation-requested', ask);
  return {
    close,
    dispose: () => {
      if (listening) {
        service.off('confirmation-requested', ask);
        service.resetSession();
      }
      close();
    },
  };
}
