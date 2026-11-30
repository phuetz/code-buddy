/**
 * Local `sayNow` registered by `voice-loop.ts`.
 * Speech-reaction failure recovery speaks through this port so it does not
 * import the voice loop. The server loads the voice loop before it wires
 * speech, so the speaker is registered before an STT failure can fire.
 */

type SayNow = (
  text: string,
  options?: { phoneDelivery?: 'env' | 'never' },
) => Promise<boolean>;

let sayNow: SayNow | undefined;

export function registerVoiceSayNow(fn: SayNow): void {
  sayNow = fn;
}

export async function sayNowViaPort(
  text: string,
  options?: { phoneDelivery?: 'env' | 'never' },
): Promise<boolean> {
  if (!sayNow) return false;
  return sayNow(text, options);
}
