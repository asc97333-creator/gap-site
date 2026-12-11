"""Tiny websocket client for public market streams. No extra dependency."""
from __future__ import annotations

import base64
import os
import socket
import ssl


def connect(host: str, path: str, origin: str, timeout: float = 15):
    ctx = ssl.create_default_context()
    raw = socket.create_connection((host, 443), timeout=timeout)
    ss = ctx.wrap_socket(raw, server_hostname=host)
    ss.settimeout(timeout)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n"
        f"User-Agent: perp-gap-monitor/1.0\r\n\r\n"
    )
    ss.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = ss.recv(4096)
        if not chunk:
            raise ConnectionError(f"{host} closed during handshake")
        buf += chunk
    head, rest = buf.split(b"\r\n\r\n", 1)
    status = head.split(b"\r\n", 1)[0].decode("latin1", "replace")
    if " 101 " not in status:
        raise ConnectionError(status[:200])
    return ss, rest


def recv(ss, buf: bytes):
    def take(n):
        nonlocal buf
        while len(buf) < n:
            chunk = ss.recv(1 << 20)
            if not chunk:
                raise ConnectionError("websocket closed")
            buf += chunk
        out, buf = buf[:n], buf[n:]
        return out

    b1, b2 = take(2)
    opcode = b1 & 0x0F
    ln = b2 & 0x7F
    if ln == 126:
        ln = int.from_bytes(take(2), "big")
    elif ln == 127:
        ln = int.from_bytes(take(8), "big")
    mask = take(4) if (b2 & 0x80) else None
    data = take(ln)
    if mask:
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return opcode, data, buf


def send(ss, opcode: int, payload: bytes):
    mask = os.urandom(4)
    ln = len(payload)
    header = bytearray([0x80 | opcode])
    if ln < 126:
        header.append(0x80 | ln)
    elif ln < 65536:
        header.append(0x80 | 126)
        header += ln.to_bytes(2, "big")
    else:
        header.append(0x80 | 127)
        header += ln.to_bytes(8, "big")
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    ss.sendall(bytes(header) + mask + masked)


def send_text(ss, text: str):
    send(ss, 1, text.encode())


def pong(ss, payload: bytes):
    send(ss, 10, payload)
