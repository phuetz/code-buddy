import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { expect, it } from 'vitest';
import { optimizeToolOutputWithLmResizer } from '../../src/context/lm-resizer-compressor.js';

it('closes the help pipe without writing to a program that already exited', async () => {
  const writes: string[] = [];
  const spawnImpl = ((_file: string, args: string[]) => {
    const probe = args.includes('--help');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      stdin: new Writable({
        write(chunk, _encoding, done) {
          writes.push(chunk.toString());
          done(probe ? new Error('write EPIPE') : undefined);
        },
      }),
    });
    setImmediate(() => {
      child.stdout.end(probe ? 'tool-output --command' : JSON.stringify({
        output: 'summary', accepted: true, original_bytes: 100, compressed_bytes: 7, exit_code: 0,
      }));
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof spawn;
  const content = 'x'.repeat(100);
  const result = await optimizeToolOutputWithLmResizer({ content }, {
    bin: 'test-help-closed', httpUrl: null, spawnImpl,
  });
  expect(writes).toEqual([content]);
  expect(result?.compressed).toBe('summary');
});
