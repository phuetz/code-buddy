import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { WindowInfo } from './types.js';

const exec = promisify(execFile);

export interface WindowEvidence {
  handle: string;
  title: string;
  pid: number;
  executable: string;
  executableSha256: string;
  processStart: string;
  bounds: WindowInfo['bounds'];
}

// Identity is checked again for every action; only immutable executable bytes
// are cached. No title-based fallback to a different application.
const hashes = new Map<string, string>();

// XRes asks the X server who owns the window. Avalonia 11, for example, does
// not set _NET_WM_PID. Do not manufacture that property or guess by title.
const xresPidScript = `
import ctypes as c, sys
class Spec(c.Structure):
    _fields_ = [('client', c.c_ulong), ('mask', c.c_ulong)]
class Value(c.Structure):
    _fields_ = [('spec', Spec), ('length', c.c_long), ('value', c.c_void_p)]
x = c.CDLL('libX11.so.6')
r = c.CDLL('libXRes.so.1')
x.XOpenDisplay.argtypes = [c.c_char_p]
x.XOpenDisplay.restype = c.c_void_p
x.XCloseDisplay.argtypes = [c.c_void_p]
r.XResQueryClientIds.argtypes = [c.c_void_p, c.c_long, c.POINTER(Spec), c.POINTER(c.c_long), c.POINTER(c.POINTER(Value))]
r.XResGetClientPid.argtypes = [c.POINTER(Value)]
r.XResGetClientPid.restype = c.c_int
r.XResClientIdsDestroy.argtypes = [c.c_long, c.POINTER(Value)]
d = x.XOpenDisplay(None)
if not d: raise RuntimeError('No X11 display')
values = c.POINTER(Value)()
count = c.c_long()
try:
    spec = Spec(int(sys.argv[1]), 2)
    if r.XResQueryClientIds(d, 1, c.byref(spec), c.byref(count), c.byref(values)) != 0:
        raise RuntimeError('XRes client identity unavailable')
    pids = {r.XResGetClientPid(c.byref(values[i])) for i in range(count.value)}
    pids.discard(-1)
    if len(pids) != 1: raise RuntimeError('No unique local owner')
    print(pids.pop())
finally:
    if values: r.XResClientIdsDestroy(count, values)
    x.XCloseDisplay(d)
`;

export async function readX11WindowPid(handle: string): Promise<number> {
  if (!/^\d+$/.test(handle) || Number(handle) <= 1) throw new Error('Invalid X11 window handle.');
  let rawPid: string;
  try {
    rawPid = (await exec('/usr/bin/python3', ['-c', xresPidScript, handle], { timeout: 3000 })).stdout;
  } catch {
    // Compatibility with X servers without XRes 1.2. Process liveness, start
    // time and executable are still checked by readWindowEvidence below.
    rawPid = (await exec('xdotool', ['getwindowpid', handle], { timeout: 3000 })).stdout;
  }
  const pid = Number(rawPid.trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Window has no verifiable process identity.');
  return pid;
}

export async function readWindowEvidence(): Promise<WindowEvidence> {
  if (process.platform !== 'linux' || !process.env.DISPLAY) {
    throw new Error('Verified window identity currently requires Linux X11. No input was sent.');
  }
  const xdo = async (...args: string[]) => (await exec('xdotool', args, { timeout: 3000 })).stdout.trim();
  // getwindowfocus works on a private Xvfb without an EWMH window manager.
  const handle = await xdo('getwindowfocus');
  if (!/^\d+$/.test(handle) || handle === '0' || handle === '1') throw new Error('No focused application window.');
  const [title, pid, geometry] = await Promise.all([
    xdo('getwindowname', handle), readX11WindowPid(handle), xdo('getwindowgeometry', '--shell', handle),
  ]);
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  const processStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (!processStart) throw new Error('Cannot verify process start time.');
  const executable = await readlink(`/proc/${pid}/exe`);
  const cacheKey = `${pid}:${processStart}:${executable}`;
  let executableSha256 = hashes.get(cacheKey);
  if (!executableSha256) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(`/proc/${pid}/exe`)) hash.update(bytes);
    executableSha256 = hash.digest('hex');
    if (hashes.size >= 16) hashes.clear();
    hashes.set(cacheKey, executableSha256);
  }
  const fields = Object.fromEntries(geometry.split('\n').map(line => line.split('=')));
  const bounds = { x: Number(fields.X), y: Number(fields.Y), width: Number(fields.WIDTH), height: Number(fields.HEIGHT) };
  if (!Object.values(bounds).every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0) {
    throw new Error('Window geometry is unavailable.');
  }
  return { handle, title, pid, executable, executableSha256, processStart, bounds };
}

export function sameWindow(a: WindowEvidence, b: WindowEvidence): boolean {
  return a.handle === b.handle && a.pid === b.pid && a.processStart === b.processStart &&
    a.executable === b.executable && a.executableSha256 === b.executableSha256 &&
    JSON.stringify(a.bounds) === JSON.stringify(b.bounds);
}
