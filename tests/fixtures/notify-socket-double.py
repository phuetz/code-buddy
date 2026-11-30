"""Test double for systemd's NOTIFY_SOCKET (AF_UNIX datagram).

Usage: python3 notify-socket-double.py <socket-path> <log-path>

Binds the socket, prints "BOUND" on stdout, then appends every datagram to
<log-path> as one line: "<monotonic-ms> <field>|<field>|...". A plain recv()
drops ancillary data, so the kernel closes the barrier pipe that
`systemd-notify` (without --no-block) waits on: the barrier completes the way
it does under a real manager. Runs until terminated.
"""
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
        data = sock.recv(65536)
        fields = data.decode("utf-8", "replace").strip().split("\n")
        log.write(f"{int(time.monotonic() * 1000)} {'|'.join(fields)}\n")
        log.flush()
        os.fsync(log.fileno())
