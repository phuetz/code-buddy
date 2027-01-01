'use strict';

// npm can unpack node-pty's Darwin prebuild without its executable bits.
// Only repair the local optional dependency, never a linked/shared tree.
if (process.platform === 'darwin') {
  const fs = require('node:fs');
  const path = require('node:path');
  try {
    // Resolve package ancestors only. Every segment below must be local.
    const helper = path.join(fs.realpathSync(__dirname), 'node_modules', 'node-pty', 'prebuilds',
      'darwin-' + process.arch, 'spawn-helper');
    if (fs.realpathSync(helper) === helper) {
      const expected = fs.lstatSync(helper, { bigint: true });
      // Darwin <sys/fcntl.h>. Node does not expose O_NOFOLLOW_ANY on all
      // versions. Have the kernel reject symlinks in parents during open
      // itself, and never retry with weaker flags if the open fails.
      const noFollowAny = fs.constants.O_NOFOLLOW_ANY ?? 0x20000000;
      // O_NOFOLLOW_ANY covers the leaf too. Darwin rejects the combination
      // with O_NOFOLLOW before opening even a regular file (EINVAL).
      const fd = fs.openSync(helper, fs.constants.O_RDONLY | noFollowAny | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        // Keep checking identity even on kernels that ignore unknown flags.
        const sameFile = stat.dev === expected.dev && stat.ino === expected.ino;
        const mode = Number(stat.mode);
        // Leave special bits and already executable files untouched.
        if (sameFile && stat.isFile() && stat.nlink === 1n && !(mode & 0o7111)
          && fs.realpathSync(helper) === helper) {
          // A parent may have changed for both lstat and open, then returned.
          // Recheck the local name against the descriptor after resolving it.
          const local = fs.lstatSync(helper, { bigint: true });
          if (local.dev === stat.dev && local.ino === stat.ino && local.mode === stat.mode && local.nlink === 1n) {
            fs.fchmodSync(fd, (mode & 0o777) | ((mode & 0o444) >> 2));
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('Could not repair optional node-pty spawn-helper:', error.code || 'unknown error');
    }
  }
}
