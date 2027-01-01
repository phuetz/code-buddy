// Only used for synchronous Windows callers without Job Objects. Keep the
// event loop here responsive while the calling thread waits. No shell or
// code generation: command, arguments and input are structured-cloned data.
import { spawn } from 'node:child_process';
import { workerData, type MessagePort } from 'node:worker_threads';

const { port, state, command, args, options } = workerData as {
  port: MessagePort;
  state: Int32Array;
  command: string;
  args: string[];
  options: { timeout: number; input?: string; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; verbatim?: boolean };
};

const { env, cwd, input, verbatim, maxBuffer = 1024 * 1024 } = options;
const stdout: Buffer[] = [];
const stderr: Buffer[] = [];
let finished = false;
let pid = 0;
let failure: NodeJS.ErrnoException | undefined;
let timer: NodeJS.Timeout | undefined;

// Wake the parent to run taskkill while this thread keeps draining pipes.
// Slot 0 is running (0), completed (1), stopping (2) or exited without a reply (3).
// Slot 1 is idle (0), spawning (-1), cancelled (-2) or the live PID.
function send(status: number | null, signal: string | null, error?: NodeJS.ErrnoException) {
  port.postMessage({
    pid, status, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
    error: error && { message: error.message, code: error.code },
  });
}

function stop(error: NodeJS.ErrnoException) {
  if (failure || finished) return;
  failure = error;
  // A descendant can hold a pipe open long after the parent exits.
  send(null, null, error);
  Atomics.store(state, 0, 2);
  Atomics.notify(state, 0);
}

function finish(status: number | null, signal: string | null, error?: NodeJS.ErrnoException) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  send(status, signal, failure ?? error);
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
}

function start() {
  if (Atomics.compareExchange(state, 1, 0, -1) !== 0) return;
  const child = spawn(command, args, { env, cwd, windowsHide: true, windowsVerbatimArguments: verbatim });
  pid = child.pid ?? 0;
  const cancelled = Atomics.exchange(state, 1, pid) === -2;
  Atomics.notify(state, 1);
  child.once('error', error => pid ? stop(error) : finish(null, null, error));
  if (cancelled) {
    child.kill('SIGKILL');
    return;
  }
  child.once('exit', () => Atomics.store(state, 1, 0));
  port.once('message', request => {
    if (request === 'kill' && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  port.unref();
  timer = setTimeout(() => stop(Object.assign(new Error('Command timed out'), { code: 'ETIMEDOUT' })), options.timeout);
  child.once('close', (code, signal) => finish(code, signal));
  const capture = (chunks: Buffer[]) => {
    let size = 0;
    return (chunk: Buffer) => {
      if (size > maxBuffer) return;
      if (size < maxBuffer) chunks.push(chunk.subarray(0, maxBuffer - size));
      size += chunk.length;
      if (size > maxBuffer) stop(Object.assign(new Error('Output limit exceeded'), { code: 'ENOBUFS' }));
    };
  };
  child.stdout.on('data', capture(stdout));
  child.stderr.on('data', capture(stderr));
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE' && error.code !== 'EOF') stop(error);
  });
  child.stdin.end(input);
}

try {
  start();
} catch (error) {
  Atomics.compareExchange(state, 1, -1, 0);
  Atomics.notify(state, 1);
  if (pid) stop(error as NodeJS.ErrnoException);
  else finish(null, null, error as NodeJS.ErrnoException);
}
