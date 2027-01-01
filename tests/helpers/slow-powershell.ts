/**
 * The product gives PowerShell four seconds to read a command, then refuses it. A busy Windows runner
 * sometimes takes longer, and the refusal then carries that reason instead of the one a test expects.
 * Ask again in this case only: every other answer is returned as it is. On GitHub's Macs, three timeouts
 * in a row were seen after successful starts, hence more attempts there.
 */
export function answered<T>(ask: () => T, attempts = process.platform === 'darwin' ? 6 : 3): T {
  let answer = ask();
  for (let left = attempts - 1; left > 0 && JSON.stringify(answer)?.includes('PowerShell parser timed out'); left--) answer = ask();
  return answer;
}

/** A Windows runner may take several times longer than usual for the same work. */
export const onWindows = (milliseconds: number, elsewhere: number): number =>
  process.platform === 'win32' ? milliseconds : elsewhere;
