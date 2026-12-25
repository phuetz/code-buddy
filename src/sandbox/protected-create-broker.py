#!/usr/bin/env python3
"""Refuse creating protected directory names inside a bubblewrap mount.

Bubblewrap can only mask a name that already has a host dentry. Creating
that dentry is the host pollution. This supervisor emulates creation
syscalls in the same mount namespace and returns EACCES when the final
path component is a protected name, so the host directory is never created.

SECCOMP_USER_NOTIF_FLAG_CONTINUE is used only when the syscall cannot
create a file (no O_CREAT and no O_TMPFILE). Those calls keep the kernel
dirfd and RESOLVE_* flags. Creations are replayed from a copied path, with
the caller's umask, or rejected. Replayed creating opens use O_NOFOLLOW:
even a benign final symlink is refused. Checking realpath before opening
would leave a race in which another process replaces that final component.
"""

from __future__ import annotations

import ctypes
import errno
import fcntl
import os
import select
import socket
import struct
import sys

SYS_PRCTL = 157
SYS_SECCOMP = 317
PR_SET_NO_NEW_PRIVS = 38
PR_SET_PDEATHSIG = 1
SECCOMP_SET_MODE_FILTER = 1
SECCOMP_GET_NOTIF_SIZES = 3
SECCOMP_FILTER_FLAG_NEW_LISTENER = 1 << 3
SECCOMP_RET_KILL = 0
SECCOMP_RET_USER_NOTIF = 0x7FC00000
SECCOMP_RET_ALLOW = 0x7FFF0000
AUDIT_ARCH_X86_64 = 0xC000003E
AT_FDCWD = -100
AT_REMOVEDIR = 0x200
O_CREAT = 0x40
O_TMPFILE_BIT = 0x400000
O_CLOEXEC = 0x80000
CREATE_FLAG_MASK = O_CREAT | O_TMPFILE_BIT
ADDFD_FLAG_SEND = 1 << 1
SECCOMP_USER_NOTIF_FLAG_CONTINUE = 1
SYS_PIDFD_OPEN = 434
SYS_PIDFD_GETFD = 438
# An absent .git may be created (git init). The directory stays masked once
# it exists, and removing or renaming that basename stays denied.
CREATE_ALLOWED = {b'.git'}

# x86_64 syscall numbers. open/openat are notified only when the creation
# bits are set in the register flags. openat2 keeps those bits in memory,
# so every openat2 is notified: non-creating calls continue in the kernel,
# creating calls are emulated.
NOTIFY_ALWAYS = (
    82, 83, 84, 85, 86, 87, 88, 133, 258, 259, 263, 264, 265, 266, 316, 437,
)
SYS_OPEN = 2
SYS_OPENAT = 257
SYS_OPENAT2 = 437
SYS_MKDIR = 83
SYS_MKDIRAT = 258
SYS_CREAT = 85
SYS_UNLINK = 87
SYS_UNLINKAT = 263
SYS_RMDIR = 84
SYS_RENAME = 82
SYS_RENAMEAT = 264
SYS_RENAMEAT2 = 316
SYS_LINK = 86
SYS_LINKAT = 265
SYS_SYMLINK = 88
SYS_SYMLINKAT = 266
SYS_MKNOD = 133
SYS_MKNODAT = 259

LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.syscall.restype = ctypes.c_long


def syscall(number: int, *args: int | bytes | ctypes._CData) -> tuple[int, int]:
    converted = []
    for arg in args:
        if isinstance(arg, bytes):
            converted.append(ctypes.c_char_p(arg))
        elif isinstance(arg, int):
            converted.append(ctypes.c_long(arg))
        else:
            converted.append(arg)
    ctypes.set_errno(0)
    rc = int(LIBC.syscall(ctypes.c_long(number), *converted))
    if rc < 0:
        err = ctypes.get_errno() or errno.EACCES
        return -1, err
    return rc, 0


def signed64(value: int) -> int:
    value &= (1 << 64) - 1
    if value >= (1 << 63):
        return value - (1 << 64)
    return value


def as_dirfd(value: int) -> int:
    # seccomp stores AT_FDCWD as a zero-extended 32-bit value, not a sign-extended one.
    value &= 0xFFFFFFFF
    if value >= 0x80000000:
        return value - 0x100000000
    return value


class NotifSizes(ctypes.Structure):
    _fields_ = (
        ('seccomp_notif', ctypes.c_uint16),
        ('seccomp_notif_resp', ctypes.c_uint16),
        ('seccomp_data', ctypes.c_uint16),
    )


class SockFilter(ctypes.Structure):
    _fields_ = (
        ('code', ctypes.c_uint16),
        ('jt', ctypes.c_uint8),
        ('jf', ctypes.c_uint8),
        ('k', ctypes.c_uint32),
    )


class SockFprog(ctypes.Structure):
    _fields_ = (
        ('len', ctypes.c_uint16),
        ('pad', ctypes.c_uint8 * 6),
        ('filter', ctypes.POINTER(SockFilter)),
    )


def ioctl_nr(direction: int, number: int, size: int) -> int:
    return (direction << 30) | (size << 16) | (ord('!') << 8) | number


def load_sizes() -> tuple[int, int, int]:
    sizes = NotifSizes()
    rc, err = syscall(SYS_SECCOMP, SECCOMP_GET_NOTIF_SIZES, 0, ctypes.byref(sizes))
    if rc != 0:
        raise OSError(err, 'seccomp size query failed')
    notif = int(sizes.seccomp_notif)
    resp = int(sizes.seccomp_notif_resp)
    if notif != 80 or resp != 24:
        raise OSError(errno.EPROTO, f'unexpected seccomp sizes {notif}/{resp}')
    return notif, resp, ioctl_nr(1, 3, 24)


def build_filter() -> ctypes.Array[SockFilter]:
    # Jumps are forward only. Creation-flag checks sit ahead of the returns.
    insns: list[list[int]] = []

    def add(code: int, jt: int, jf: int, k: int) -> int:
        insns.append([code, jt, jf, k])
        return len(insns) - 1

    def jt_to(src: int, dst: int) -> None:
        insns[src][1] = dst - (src + 1)

    def jf_to(src: int, dst: int) -> None:
        insns[src][2] = dst - (src + 1)

    def ja_to(src: int, dst: int) -> None:
        insns[src][3] = dst - (src + 1)

    add(0x20, 0, 0, 4)
    arch_jeq = add(0x15, 0, 0, AUDIT_ARCH_X86_64)
    add(0x20, 0, 0, 0)
    always = [add(0x15, 0, 0, nr) for nr in NOTIFY_ALWAYS]
    open_jeq = add(0x15, 0, 0, SYS_OPEN)
    openat_jeq = add(0x15, 0, 0, SYS_OPENAT)
    skip_flags = add(0x05, 0, 0, 0)
    open_flags = add(0x20, 0, 0, 24)
    open_jset = add(0x45, 0, 0, CREATE_FLAG_MASK)
    open_skip = add(0x05, 0, 0, 0)
    openat_flags = add(0x20, 0, 0, 32)
    openat_jset = add(0x45, 0, 0, CREATE_FLAG_MASK)
    allow = add(0x06, 0, 0, SECCOMP_RET_ALLOW)
    notify = add(0x06, 0, 0, SECCOMP_RET_USER_NOTIF)
    kill = add(0x06, 0, 0, SECCOMP_RET_KILL)

    jf_to(arch_jeq, kill)
    for idx in always:
        jt_to(idx, notify)
    jt_to(open_jeq, open_flags)
    jt_to(openat_jeq, openat_flags)
    ja_to(skip_flags, allow)
    jt_to(open_jset, notify)
    ja_to(open_skip, allow)
    jt_to(openat_jset, notify)

    for code, jt, jf, k in insns:
        if jt > 255 or jf > 255 or k > 0xFFFFFFFF:
            raise OSError(errno.EPROTO, f'bpf jump out of range {code}')
    if ctypes.sizeof(SockFilter) != 8 or ctypes.sizeof(SockFprog) != 16:
        raise OSError(errno.EPROTO, 'unexpected bpf structure size')
    filters = (SockFilter * len(insns))()
    for i, (code, jt, jf, k) in enumerate(insns):
        filters[i] = SockFilter(code, jt, jf, k)
    return filters


def install_listener(filters: ctypes.Array[SockFilter]) -> int:
    rc, err = syscall(SYS_PRCTL, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
    if rc != 0:
        raise OSError(err, 'no_new_privs failed')
    prog = SockFprog(len(filters), (ctypes.c_uint8 * 6)(), ctypes.cast(filters, ctypes.POINTER(SockFilter)))
    fd, err = syscall(
        SYS_SECCOMP,
        SECCOMP_SET_MODE_FILTER,
        SECCOMP_FILTER_FLAG_NEW_LISTENER,
        ctypes.byref(prog),
    )
    if fd < 0:
        raise OSError(err, 'seccomp listener failed')
    return fd


def send_fd(sock: socket.socket, fd: int) -> None:
    sock.sendmsg([b'1'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack('i', fd))])


def recv_fd(sock: socket.socket) -> int:
    _msg, ancdata, _flags, _addr = sock.recvmsg(1, socket.CMSG_LEN(4))
    for _level, typ, data in ancdata:
        if typ == socket.SCM_RIGHTS and len(data) >= 4:
            return struct.unpack('i', data[:4])[0]
    raise OSError(errno.EPROTO, 'listener fd missing')


def read_mem(pid: int, addr: int, size: int) -> bytes | None:
    if addr <= 0 or size <= 0:
        return None
    try:
        mem = os.open(f'/proc/{pid}/mem', os.O_RDONLY)
    except OSError:
        return None
    try:
        os.lseek(mem, addr, os.SEEK_SET)
        buf = os.read(mem, size)
    except OSError:
        return None
    finally:
        os.close(mem)
    return buf or None


def read_cstr(pid: int, addr: int) -> bytes | None:
    buf = read_mem(pid, addr, 4096)
    if buf is None:
        return None
    end = buf.find(b'\x00')
    if end < 0:
        return None
    return buf[:end]


def final_component(path: bytes) -> bytes:
    stripped = path.rstrip(b'/')
    if not stripped:
        return b''
    return stripped.rsplit(b'/', 1)[-1]


def absolute_path(pid: int, dirfd: int, raw: bytes) -> bytes | None:
    if raw.startswith(b'/'):
        return os.path.normpath(raw)
    if dirfd == AT_FDCWD:
        link = f'/proc/{pid}/cwd'
    else:
        link = f'/proc/{pid}/fd/{dirfd}'
    try:
        base = os.readlink(link)
    except OSError:
        return None
    return os.path.normpath(os.path.join(os.fsencode(base), raw))


def path_pair(pid: int, dirfd: int, ptr: int) -> tuple[bytes, bytes] | None:
    raw = read_cstr(pid, ptr)
    if raw is None:
        return None
    resolved = absolute_path(pid, dirfd, raw)
    if resolved is None:
        return None
    return raw, resolved


def blocked(names: set[bytes], raw: bytes, resolved: bytes) -> bool:
    return final_component(raw) in names or final_component(resolved) in names


def read_umask(pid: int) -> int | None:
    try:
        with open(f'/proc/{pid}/status', 'rb') as handle:
            for line in handle:
                if line.startswith(b'Umask:'):
                    return int(line.split()[1], 8)
    except (OSError, IndexError, ValueError):
        return None
    return None


def call_with_umask(pid: int, action):
    wanted = read_umask(pid)
    previous = os.umask(wanted) if wanted is not None else None
    try:
        return action()
    finally:
        if previous is not None:
            os.umask(previous)


def child_dirfd(pid: int, dirfd: int) -> tuple[int, int]:
    """Duplicate the caller's directory fd into this supervisor.

    Replaying openat2 on an absolute path breaks RESOLVE_BENEATH. The
    caller's fd number is not valid here, so AT_FDCWD goes through
    /proc/<pid>/cwd and any other dirfd is duplicated with pidfd_getfd.
    """
    if dirfd == AT_FDCWD:
        try:
            return os.open(f'/proc/{pid}/cwd', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC), 0
        except OSError as exc:
            return -1, exc.errno or errno.EACCES
    pidfd, err = syscall(SYS_PIDFD_OPEN, pid, 0)
    if err or pidfd < 0:
        return -1, err or errno.EACCES
    try:
        duped, derr = syscall(SYS_PIDFD_GETFD, pidfd, dirfd, 0)
    finally:
        os.close(pidfd)
    if derr or duped < 0:
        return -1, derr or errno.EACCES
    try:
        os.set_inheritable(duped, False)
    except OSError:
        pass
    return duped, 0


def replay_openat2(pid: int, dirfd: int, raw: bytes, blob: bytes, how_size: int) -> tuple[int, int]:
    held, err = child_dirfd(pid, dirfd)
    if err or held < 0:
        return -1, err or errno.EACCES
    how = ctypes.create_string_buffer(blob)
    try:
        return syscall(SYS_OPENAT2, held, raw, ctypes.addressof(how), how_size)
    finally:
        os.close(held)


def recv_notif(listener: int, size: int) -> dict[str, int] | None:
    buf = bytearray(size)
    try:
        fcntl_ioctl(listener, ioctl_nr(3, 0, size), buf)
    except OSError as exc:
        if exc.errno in (errno.EINTR, errno.ENOENT):
            return None
        raise
    nid, pid, _flags, nr, _arch, _ip = struct.unpack_from('=QIIiIQ', buf, 0)
    args = struct.unpack_from('=6Q', buf, 32)
    return {'id': nid, 'pid': pid, 'nr': nr, 'a0': args[0], 'a1': args[1], 'a2': args[2], 'a3': args[3], 'a4': args[4]}


def fcntl_ioctl(fd: int, request: int, buf: bytearray | bytes) -> None:
    fcntl.ioctl(fd, request, buf, True)


def send_resp(listener: int, resp_size: int, nid: int, val: int, error: int, flags: int = 0) -> None:
    # x86 returns `error ?: val` in rax. A positive error field is a
    # successful result, so a rejection is a negative value with error 0.
    # CONTINUE asks the kernel to run the original syscall; val and error stay 0.
    if flags & SECCOMP_USER_NOTIF_FLAG_CONTINUE:
        reported = 0
        err_field = 0
        flag_field = SECCOMP_USER_NOTIF_FLAG_CONTINUE
    else:
        reported = -int(error) if error else int(val)
        err_field = 0
        flag_field = 0
    blob = struct.pack('=QqiI', nid, reported, err_field, flag_field)
    if len(blob) != resp_size:
        raise OSError(errno.EPROTO, 'response size mismatch')
    try:
        fcntl_ioctl(listener, ioctl_nr(3, 1, resp_size), blob)
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            raise


def add_fd(listener: int, addfd_ioctl: int, nid: int, src: int, cloexec: bool) -> None:
    flags = O_CLOEXEC if cloexec else 0
    blob = struct.pack('=QIIII', nid, ADDFD_FLAG_SEND, src, 0, flags)
    fcntl_ioctl(listener, addfd_ioctl, blob)


def emulate(nr: int, args: list[int | bytes]) -> tuple[int, int]:
    return syscall(nr, *args)


def install_created_fd(listener: int, addfd_ioctl: int, resp_size: int, nid: int, fd: int, err: int, cloexec: bool) -> None:
    if err or fd < 0:
        send_resp(listener, resp_size, nid, 0, err or errno.EACCES)
        return
    try:
        add_fd(listener, addfd_ioctl, nid, fd, cloexec)
    except OSError as exc:
        if exc.errno != errno.ENOENT:
            send_resp(listener, resp_size, nid, 0, exc.errno or errno.EACCES)
    finally:
        os.close(fd)


def serve(listener: int, names: set[bytes], notif_size: int, resp_size: int, addfd_ioctl: int) -> None:
    note = recv_notif(listener, notif_size)
    if note is None:
        return
    nid = note['id']
    try:
        action = classify(note, names)
        if action[0] == 'continue':
            send_resp(listener, resp_size, nid, 0, 0, SECCOMP_USER_NOTIF_FLAG_CONTINUE)
            return
        if action[0] == 'errno':
            send_resp(listener, resp_size, nid, 0, int(action[1]))
            return

        def perform() -> tuple:
            if action[0] == 'open':
                fd, err = emulate(int(action[1]), list(action[2]))
                return ('open', fd, err, bool(action[3]))
            if action[0] == 'openat2':
                fd, err = replay_openat2(note['pid'], int(action[1]), action[2], action[3], int(action[4]))
                return ('open', fd, err, bool(action[5]))
            rc, err = emulate(int(action[1]), list(action[2]))
            return ('call', rc, err)

        outcome = call_with_umask(note['pid'], perform)
        if outcome[0] == 'open':
            install_created_fd(listener, addfd_ioctl, resp_size, nid, int(outcome[1]), int(outcome[2]), bool(outcome[3]))
            return
        _kind, rc, err = outcome
        if err:
            send_resp(listener, resp_size, nid, 0, err)
        else:
            send_resp(listener, resp_size, nid, rc, 0)
    except Exception:
        try:
            send_resp(listener, resp_size, nid, 0, errno.EACCES)
        except OSError:
            pass


def classify(note: dict[str, int], names: set[bytes]) -> tuple:
    pid = note['pid']
    nr = note['nr']
    a0, a1, a2, a3, a4 = note['a0'], note['a1'], note['a2'], note['a3'], note['a4']

    def one(dirfd: int, ptr: int) -> tuple[bytes, bytes] | None:
        return path_pair(pid, dirfd, ptr)

    def refuse_or(pair: tuple[bytes, bytes] | None, creating: bool = False) -> tuple | None:
        if pair is None:
            return ('errno', errno.EACCES)
        checked = {name for name in names if name not in CREATE_ALLOWED} if creating else names
        if blocked(checked, pair[0], pair[1]):
            return ('errno', errno.EACCES)
        return None

    if nr in (SYS_MKDIR, SYS_RMDIR, SYS_UNLINK):
        pair = one(AT_FDCWD, a0)
        refused = refuse_or(pair, creating=(nr == SYS_MKDIR))
        if refused:
            return refused
        assert pair is not None
        if nr == SYS_MKDIR:
            return ('call', SYS_MKDIRAT, [AT_FDCWD, pair[1], a1 & 0xFFFFFFFF])
        if nr == SYS_RMDIR:
            return ('call', SYS_UNLINKAT, [AT_FDCWD, pair[1], AT_REMOVEDIR])
        return ('call', SYS_UNLINKAT, [AT_FDCWD, pair[1], 0])

    if nr == SYS_MKDIRAT:
        pair = one(as_dirfd(a0), a1)
        refused = refuse_or(pair, creating=True)
        if refused:
            return refused
        assert pair is not None
        return ('call', SYS_MKDIRAT, [AT_FDCWD, pair[1], a2 & 0xFFFFFFFF])

    if nr == SYS_UNLINKAT:
        pair = one(as_dirfd(a0), a1)
        refused = refuse_or(pair)
        if refused:
            return refused
        assert pair is not None
        return ('call', SYS_UNLINKAT, [AT_FDCWD, pair[1], a2 & 0xFFFFFFFF])

    if nr in (SYS_CREAT, SYS_OPEN):
        ptr = a0
        flags = (O_CREAT | os.O_WRONLY | os.O_TRUNC) if nr == SYS_CREAT else a1
        mode = a1 if nr == SYS_CREAT else a2
        pair = one(AT_FDCWD, ptr)
        refused = refuse_or(pair, creating=True)
        if refused:
            return refused
        assert pair is not None
        return ('open', SYS_OPENAT, [AT_FDCWD, pair[1], flags | os.O_NOFOLLOW, mode & 0xFFFFFFFF], bool(flags & O_CLOEXEC))

    if nr == SYS_OPENAT:
        pair = one(as_dirfd(a0), a1)
        refused = refuse_or(pair, creating=True)
        if refused:
            return refused
        assert pair is not None
        return ('open', SYS_OPENAT, [AT_FDCWD, pair[1], signed64(a2) | os.O_NOFOLLOW, a3 & 0xFFFFFFFF], bool(a2 & O_CLOEXEC))

    if nr == SYS_OPENAT2:
        how_size = a3
        if how_size < 24 or how_size > 256:
            return ('errno', errno.EACCES)
        blob = read_mem(pid, a2, how_size)
        if blob is None or len(blob) < 24:
            return ('errno', errno.EACCES)
        flags, _mode, _resolve = struct.unpack_from('=QQQ', blob)
        if (flags & CREATE_FLAG_MASK) == 0:
            return ('continue',)
        pair = one(as_dirfd(a0), a1)
        refused = refuse_or(pair, creating=True)
        if refused:
            return refused
        assert pair is not None
        # Modify only the copied flags; keep mode, resolve and any extension
        # bytes intact. The kernel rejects a final symlink during the open,
        # including when it was swapped in after the path check.
        blob = struct.pack('=Q', flags | os.O_NOFOLLOW) + blob[8:]
        return ('openat2', as_dirfd(a0), pair[0], blob, how_size, bool(flags & O_CLOEXEC))

    if nr in (SYS_RENAME, SYS_LINK):
        left = one(AT_FDCWD, a0)
        right = one(AT_FDCWD, a1)
        if left is None or right is None:
            return ('errno', errno.EACCES)
        if blocked(names, left[0], left[1]) or blocked(names, right[0], right[1]):
            return ('errno', errno.EACCES)
        target = SYS_RENAMEAT if nr == SYS_RENAME else SYS_LINKAT
        extra = [0] if nr == SYS_LINK else []
        return ('call', target, [AT_FDCWD, left[1], AT_FDCWD, right[1], *extra])

    if nr in (SYS_RENAMEAT, SYS_RENAMEAT2, SYS_LINKAT):
        left = one(as_dirfd(a0), a1)
        right = one(as_dirfd(a2), a3)
        if left is None or right is None:
            return ('errno', errno.EACCES)
        if blocked(names, left[0], left[1]) or blocked(names, right[0], right[1]):
            return ('errno', errno.EACCES)
        if nr == SYS_RENAMEAT:
            return ('call', SYS_RENAMEAT, [AT_FDCWD, left[1], AT_FDCWD, right[1]])
        if nr == SYS_LINKAT:
            return ('call', SYS_LINKAT, [AT_FDCWD, left[1], AT_FDCWD, right[1], a4 & 0xFFFFFFFF])
        return ('call', SYS_RENAMEAT2, [AT_FDCWD, left[1], AT_FDCWD, right[1], a4 & 0xFFFFFFFF])

    if nr == SYS_SYMLINK:
        link = one(AT_FDCWD, a1)
        refused = refuse_or(link)
        if refused:
            return refused
        target = read_cstr(pid, a0)
        if target is None or link is None:
            return ('errno', errno.EACCES)
        return ('call', SYS_SYMLINKAT, [target, AT_FDCWD, link[1]])

    if nr == SYS_SYMLINKAT:
        link = one(as_dirfd(a1), a2)
        refused = refuse_or(link)
        if refused:
            return refused
        target = read_cstr(pid, a0)
        if target is None or link is None:
            return ('errno', errno.EACCES)
        return ('call', SYS_SYMLINKAT, [target, AT_FDCWD, link[1]])

    if nr == SYS_MKNOD:
        pair = one(AT_FDCWD, a0)
        refused = refuse_or(pair)
        if refused:
            return refused
        assert pair is not None
        return ('call', SYS_MKNODAT, [AT_FDCWD, pair[1], a1, a2])

    if nr == SYS_MKNODAT:
        pair = one(as_dirfd(a0), a1)
        refused = refuse_or(pair)
        if refused:
            return refused
        assert pair is not None
        return ('call', SYS_MKNODAT, [AT_FDCWD, pair[1], a2, a3])

    return ('errno', errno.EACCES)


def supervise(child: int, listener: int, names: set[bytes], notif_size: int, resp_size: int, addfd_ioctl: int) -> int:
    status = 1
    while True:
        try:
            done, status = os.waitpid(child, os.WNOHANG)
        except ChildProcessError:
            break
        readable, _, _ = select.select([listener], [], [], 0.05)
        if readable:
            serve(listener, names, notif_size, resp_size, addfd_ioctl)
            continue
        if done == child:
            break
    if os.WIFEXITED(status):
        return int(os.WEXITSTATUS(status))
    if os.WIFSIGNALED(status):
        return 128 + int(os.WTERMSIG(status))
    return 1


def main() -> None:
    if len(sys.argv) < 3:
        sys.stderr.write('protected create broker: usage requires names and a command\n')
        os._exit(127)
    names = {item.encode() for item in sys.argv[1].split(',') if item}
    command = sys.argv[2:]
    try:
        notif_size, resp_size, addfd_ioctl = load_sizes()
        filters = build_filter()
    except OSError as exc:
        sys.stderr.write(f'protected create broker unavailable: {exc.strerror}\n')
        os._exit(127)

    host, remote = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    child = os.fork()
    if child == 0:
        host.close()
        try:
            syscall(SYS_PRCTL, PR_SET_PDEATHSIG, 9, 0, 0, 0)
            listener = install_listener(filters)
            send_fd(remote, listener)
            os.close(listener)
            remote.close()
            os.execvp(command[0], command)
        except Exception:
            os._exit(127)
        os._exit(127)

    remote.close()
    try:
        listener = recv_fd(host)
    except OSError as exc:
        sys.stderr.write(f'protected create broker unavailable: {exc.strerror}\n')
        os._exit(127)
    finally:
        host.close()
    try:
        code = supervise(child, listener, names, notif_size, resp_size, addfd_ioctl)
    finally:
        os.close(listener)
    os._exit(code)


if __name__ == '__main__':
    main()
