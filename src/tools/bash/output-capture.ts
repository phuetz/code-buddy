import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { BoundedOutput } from '../../utils/bounded-output.js';

export const SHELL_INLINE_BYTES = 30_000;

/** Spill before dropping any bytes. Short commands create no files. */
export class ShellOutputCapture {
  private readonly preview: BoundedOutput;
  private fd: number | undefined;
  private savedPath: string | undefined;
  private storageError: string | undefined;
  private closed = false;
  private initialChunks: Buffer[] = [];

  constructor(private readonly cwd: string, capacity = SHELL_INLINE_BYTES) {
    this.preview = new BoundedOutput(capacity);
  }

  append(chunk: string | Buffer): void {
    if (this.closed) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    try {
      if (this.fd === undefined && !this.storageError
        && this.preview.retainedBytes + bytes.length > this.preview.capacity) {
        let directory = realpathSync(this.cwd);
        for (const part of ['.codebuddy', 'tool-output']) {
          directory = join(directory, part);
          try { mkdirSync(directory, { mode: 0o700 }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
            throw new Error('Output directory must be a real directory');
          }
        }
        const session = mkdtempSync(join(directory, 'session-'));
        this.savedPath = join(session, 'shell.log');
        this.fd = openSync(this.savedPath, 'wx', 0o600);
        for (const initial of this.initialChunks) this.write(initial);
        this.initialChunks = [];
      }
      if (this.fd !== undefined && !this.storageError) this.write(bytes);
      else if (!this.storageError) this.initialChunks.push(Buffer.from(bytes));
    } catch (error) {
      this.storageError = error instanceof Error ? error.message : String(error);
      this.initialChunks = [];
    }
    this.preview.append(bytes);
  }

  private write(bytes: Buffer): void {
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(this.fd!, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('Output storage stopped accepting data');
      offset += written;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.initialChunks = [];
    if (this.fd !== undefined) {
      try { closeSync(this.fd); }
      catch (error) { this.storageError = error instanceof Error ? error.message : String(error); }
      this.fd = undefined;
    }
  }

  get truncated(): boolean { return this.preview.omittedBytes > 0; }

  text(): string {
    const text = this.preview.text();
    if (!this.truncated) return text;
    return text + (this.savedPath && !this.storageError
      ? `\n[Full output saved to ${this.savedPath} — use view_file with start_line/end_line to inspect]`
      : `\n[Full output could not be saved: ${this.storageError ?? 'storage unavailable'}; omitted bytes cannot be recovered]`);
  }
}

export function captureShellOutput(cwd: string, stdout: string, stderr = '', capacity = SHELL_INLINE_BYTES): string {
  const capture = new ShellOutputCapture(cwd, capacity);
  capture.append(stdout);
  if (stderr) capture.append(`${stdout ? '\nSTDERR: ' : ''}${stderr}`);
  capture.close();
  return capture.text();
}
