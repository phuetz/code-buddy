import type childProcess from 'node:child_process';
import { join } from 'node:path';

// Windows does not execute a shebang. Change only the launcher, keeping
// Docker's argv (including quoted inspect templates), pipes and real PIDs.
export function dockerCli(cp: typeof childProcess) {
  function redirect<T extends typeof cp.spawn | typeof cp.spawnSync | typeof cp.execFile>(fn: T): T {
    return new Proxy(fn, {
      apply(target, receiver, args) {
        if (args[0] === 'docker') {
          args[0] = process.execPath;
          args[1] = [join(process.env.FAKE_DOCKER!, 'docker.cjs'), ...args[1]];
        }
        return Reflect.apply(target, receiver, args);
      },
    });
  }
  return {
    spawn: redirect(cp.spawn),
    spawnSync: redirect(cp.spawnSync),
    execFile: redirect(cp.execFile),
  };
}
