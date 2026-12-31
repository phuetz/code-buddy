import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const close = vi.fn();
const question = vi.fn<(prompt: string) => Promise<string>>();
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question, close }) }));

import { answerInTerminal } from '../../src/commands/terminal-confirmation.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

const terminal = process.stdin.isTTY;
/** What the autonomous runner asks before it edits the current directory. */
const request = (service: ConfirmationService) => service.requestConfirmation({
  operation: 'self_improvement', filename: '/projet', content: 'Task: changer a',
});

beforeEach(() => {
  process.stdin.isTTY = true;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  question.mockReset();
  close.mockReset();
});

afterEach(() => {
  process.stdin.isTTY = terminal;
  vi.restoreAllMocks();
});

it.each([['y', true], ['oui', true], ['', false], ['non', false]])('asks in the terminal: "%s" gives %s', async (answer, confirmed) => {
  const service = ConfirmationService.getInstance();
  question.mockResolvedValue(answer);
  const asking = answerInTerminal(service);
  await expect(request(service)).resolves.toMatchObject({ confirmed });
  expect(question).toHaveBeenCalledOnce();
  asking.dispose();
  expect(service.listenerCount('confirmation-requested')).toBe(0);
});

it('adds nothing without a terminal, or next to an interface that already asks', async () => {
  const service = ConfirmationService.getInstance();
  const other = vi.fn();
  service.on('confirmation-requested', other);
  answerInTerminal(service).dispose();
  expect(service.listenerCount('confirmation-requested')).toBe(1);
  service.off('confirmation-requested', other);

  process.stdin.isTTY = false;
  answerInTerminal(service);
  expect(service.listenerCount('confirmation-requested')).toBe(0);
  await expect(request(service)).resolves.toMatchObject({ confirmed: false });
  expect(question).not.toHaveBeenCalled();
});

it('rejects the exact request and closes the prompt on input failure before disposal', async () => {
  const service = ConfirmationService.getInstance();
  const reject = vi.spyOn(service, 'rejectOperation');
  const asking = answerInTerminal(service);
  question.mockRejectedValueOnce(new Error('closed'));
  const pending = request(service);
  try {
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(reject).toHaveBeenCalledWith('Approval input closed', expect.any(String));
    await expect(pending).resolves.toMatchObject({ confirmed: false, feedback: 'Approval input closed' });
  } finally {
    asking.dispose();
  }
});
