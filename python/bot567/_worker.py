"""Common local transport. Each listener exposes exactly one service."""

import io
import os
import signal
import stat
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

import grpc

from .v2 import runtime_pb2 as wire


@dataclass(frozen=True)
class Media:
    """The SDK closes source on completion, failure or cancellation."""
    name: str
    mime: str
    size: int
    source: BinaryIO
    actions: wire.PhotoActions | None = None

    @classmethod
    def from_bytes(cls, name: str, mime: str, data: bytes, *,
                   actions: wire.PhotoActions | None = None) -> "Media":
        return cls(name, mime, len(data), io.BytesIO(data), actions=actions)


def serve(path: str, worker, register) -> None:
    sock = Path(path)
    directory = sock.parent.lstat()
    if (not sock.is_absolute() or str(sock) != path or len(os.fsencode(path)) > 107
            or any(c in path for c in "?#%")
            or not stat.S_ISDIR(directory.st_mode)
            or directory.st_uid != os.getuid() or directory.st_mode & 0o077
            or os.path.lexists(sock) or sock.resolve() != sock):
        raise ValueError("Use a new socket inside a private directory")
    with ThreadPoolExecutor(max_workers=4) as pool:
        server = grpc.server(pool, maximum_concurrent_rpcs=16, options=(
            ("grpc.max_receive_message_length", 65536),
            ("grpc.max_send_message_length", 65536),
        ))
        register(worker, server)
        creds = grpc.local_server_credentials(grpc.LocalConnectionType.UDS)
        if not server.add_secure_port(f"unix://{sock}", creds):
            raise RuntimeError("Cannot bind worker socket")
        server.start()
        try:
            previous = signal.signal(signal.SIGTERM, lambda *_: server.stop(2))
            try:
                server.wait_for_termination()
            finally:
                signal.signal(signal.SIGTERM, previous)
        finally:
            server.stop(2).wait()
