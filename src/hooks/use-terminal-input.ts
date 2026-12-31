import { writeSync } from 'node:fs';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { useInput, useStdin, useStdout } from 'ink';
import type { Key } from './use-enhanced-input.js';
import { BracketedPaste } from './bracketed-paste.js';
import { inkControlsEnabled } from '../ui/ink-audit.js';

export function useTerminalInput(handler: (text: string, key: Key) => void, isActive = true) {
  const { internal_eventEmitter: emitter } = useStdin() as unknown as { internal_eventEmitter?: NodeJS.EventEmitter };
  const { stdout } = useStdout();
  const enabled = inkControlsEnabled() && isActive;
  const raw = useRef('');
  const parser = useRef(new BracketedPaste());
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const replaying = useRef(false);
  useLayoutEffect(() => {
    if (!emitter || !enabled) return;
    const remember = (chunk: unknown) => { raw.current = String(chunk); };
    emitter.prependListener('input', remember);
    let active = stdout.isTTY;
    const disablePaste = () => {
      if (!active) return;
      active = false;
      // process.exit() from an Ink input callback can bypass React cleanup.
      if ('fd' in stdout && typeof stdout.fd === 'number') writeSync(stdout.fd, '\x1b[?2004l');
      else stdout.write('\x1b[?2004l');
    };
    if (active) {
      stdout.write('\x1b[?2004h');
      process.once('exit', disablePaste);
    }
    return () => {
      process.off('exit', disablePaste);
      disablePaste();
      emitter.removeListener('input', remember);
      clearTimeout(timer.current);
      parser.current = new BracketedPaste();
    };
  }, [emitter, enabled, stdout]);

  // Let Ink decode ordinary keys adjacent to a frame with its normal key map.
  function replay(chunk: string) {
    replaying.current = true;
    try { emitter?.emit('input', chunk); }
    finally { replaying.current = false; }
  }
  // Ink subscribes in a passive effect. Keep its listener installed while
  // switching the editor/menu routing as soon as the render commits.
  const read: Parameters<typeof useInput>[0] = (text, key) => {
    const chunk = raw.current;
    if (!enabled || !emitter || replaying.current) {
      handler(text, enabled ? { ...key, sequence: chunk } : key);
      return;
    }
    clearTimeout(timer.current);
    const parts = parser.current.read(chunk);
    for (const part of parts) {
      if (part.paste) handler(part.text, { paste: true });
      else if (part.text === chunk) handler(text, { ...key, sequence: chunk });
      else replay(part.text);
    }
    // A standalone Escape is indistinguishable from the start of an ANSI frame.
    if (parser.current.waitingForStart) timer.current = setTimeout(() => replay(parser.current.takePrefix()), 60);
  };
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });
  const listener = useCallback<Parameters<typeof useInput>[0]>((text, key) => latest.current(text, key), []);
  useInput(listener, { isActive });
}
