import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export type LingerStatus = 'enabled' | 'disabled' | 'unknown';

/** Read-only; enabling linger remains an explicit administrator decision. */
export async function diagnoseLinger(uid = process.getuid?.()): Promise<{ status: LingerStatus; instruction: string }> {
  if (uid === undefined) return { status: 'unknown', instruction: 'Check linger with loginctl show-user.' };
  const instruction = `If desired, an administrator can run: loginctl enable-linger ${uid}`;
  try {
    const { stdout } = await execFileAsync('loginctl', ['show-user', String(uid), '--property=Linger', '--value'], { timeout: 5000 });
    const value = stdout.trim();
    return { status: value === 'yes' ? 'enabled' : value === 'no' ? 'disabled' : 'unknown', instruction };
  } catch {
    return { status: 'unknown', instruction };
  }
}
