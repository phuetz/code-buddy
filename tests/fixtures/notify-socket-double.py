"""Test double for systemd's NOTIFY_SOCKET (AF_UNIX datagram).

Usage: python3 notify-socket-double.py <socket-path> <log-path>

Binds the socket, prints "BOUND" on stdout, then appends every datagram to
<log-path> as one line: "<monotonic-ms> <field>|<field>|...". Hold the barrier pipe
until the log is durable. A plain recv() drops the descriptor too early and
lets systemd-notify return before its barrier is visible to the test. Runs until terminated.
"""
import array
import os
import socket
import sys
import time

path, log_path = sys.argv[1], sys.argv[2]
sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
sock.bind(path)
print("BOUND", flush=True)
with open(log_path, "a", encoding="utf-8") as log:
    while True:
        rights = array.array("i")
        data, ancillary, flags, _ = sock.recvmsg(65536, socket.CMSG_SPACE(rights.itemsize))
        if flags & socket.MSG_CTRUNC:
            raise RuntimeError("truncated notification descriptors")
        for level, kind, payload in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                rights.frombytes(payload)
        fields = data.decode("utf-8", "replace").strip().split("\n")
        log.write(f"{int(time.monotonic() * 1000)} {'|'.join(fields)}\n")
        log.flush()
        os.fsync(log.fileno())
        for fd in rights:
            os.close(fd)
