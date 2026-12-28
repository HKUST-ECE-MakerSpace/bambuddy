"""BambuTunnelLocal (:6000) upload fallback for printers with no external storage.

H2-series, P2S and X2D firmware keep sliced 3MF files on internal eMMC and
BambuStudio uploads them over the TLS ``:6000`` "BambuTunnelLocal" service
(chunked ``cmdtype=5`` upload), then prints them with MQTT ``project_file``
``url = "brtc://emmc/<name>"``. FTPS on :990 only serves external storage
(SD card / USB stick root), so a printer with no card/stick cannot receive an
FTPS upload at all (``553 Could not create file``).

This module implements the upload half of that tunnel so the queue scheduler
can dispatch to those printers without external storage (upstream issue #2762).
The wire protocol was reverse-engineered by the ClusterM/open-bambu-networking
project (AGPL-3.0, https://github.com/ClusterM/open-bambu-networking,
research/06.04-port-6000.md and tools/bambu6000_client.py); this is a Python
port of the login + ability + chunked-upload subset.

Only used when the printer reports no external storage and the model is in
``supports_internal_storage_upload``; printers with a card or stick keep the
existing FTPS path unchanged.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import socket
import ssl
import struct
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)

PORT = 6000

MAGIC_LOGIN = 0x0101013F
MAGIC_CTRL = 0x0102013F

MTYPE_CTRL_SETUP = 12291
MTYPE_CTRL_JSON = 12289

CMD_LIST = 1
CMD_DELETE = 3
CMD_UPLOAD = 5
CMD_ABILITY = 7

RESULT_OK = 0
RESULT_CONTINUE = 1
# Seen on H2C/P2S for some completed operations (name already known / post-upload
# verification quirks); treat as success wherever the ClusterM client does.
RESULT_ACCEPTED = 19


class TunnelError(Exception):
    """Raised when a :6000 tunnel session or upload fails."""


class UploadCancelledTunnel(TunnelError):
    """The upload's overall deadline expired mid-transfer."""


def _frame_header(payload_len: int, magic: int, seq: int) -> bytes:
    return struct.pack("<IIII", payload_len, magic, seq & 0xFFFFFFFF, 0)


def _split_body(body: bytes) -> tuple[dict[str, Any] | None, bytes]:
    """Split a reply frame body into its leading JSON object and binary tail."""
    if b"\n\n" in body:
        head, tail = body.split(b"\n\n", 1)
    else:
        head, tail = body, b""
    text = head.decode("utf-8", errors="ignore").strip()
    if text.startswith("{"):
        try:
            obj = json.loads(text)
        except json.JSONDecodeError:
            decoder = json.JSONDecoder()
            try:
                obj, _end = decoder.raw_decode(text)
            except json.JSONDecodeError:
                return None, body
        if isinstance(obj, dict):
            return obj, tail
    return None, body


class TunnelClient:
    """Synchronous BambuTunnelLocal client (one upload/delete per session)."""

    def __init__(self, host: str, access_code: str, serial: str | None = None, timeout: float = 15.0) -> None:
        self.host = host
        self.access_code = access_code
        self.serial = serial
        self.timeout = timeout
        self._sock: ssl.SSLSocket | None = None
        self._buf = bytearray()
        self._frame_seq = int(time.time() * 1000) & 0x7FFFFFFF or 1
        self._cmd_seq = 1

    # -- framing ---------------------------------------------------------
    def _next_frame_seq(self) -> int:
        self._frame_seq += 1
        return self._frame_seq

    def _send_frame(self, magic: int, payload: bytes) -> None:
        assert self._sock is not None
        self._sock.sendall(_frame_header(len(payload), magic, self._next_frame_seq()))
        if payload:
            self._sock.sendall(payload)

    def _send_ctrl(self, obj: dict[str, Any]) -> None:
        if "mtype" not in obj:
            obj = {"mtype": MTYPE_CTRL_JSON, **obj}
        payload = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        self._send_frame(MAGIC_CTRL, payload)

    def _recv_exact(self, n: int, deadline: float) -> bytes:
        assert self._sock is not None
        while len(self._buf) < n:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TunnelError("timed out waiting for printer tunnel reply")
            self._sock.settimeout(max(0.5, min(remaining, self.timeout)))
            try:
                chunk = self._sock.recv(65536)
            except socket.timeout as exc:
                raise TunnelError("timed out waiting for printer tunnel reply") from exc
            if not chunk:
                raise TunnelError("printer closed the tunnel connection")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _recv_frame(self, deadline: float) -> tuple[int, bytes]:
        header = self._recv_exact(16, deadline)
        plen, magic, _seq, _reserved = struct.unpack("<IIII", header)
        if plen > 64 * 1024 * 1024:
            raise TunnelError(f"unreasonable tunnel frame length {plen}")
        body = self._recv_exact(plen, deadline) if plen else b""
        return magic, body

    def _read_json_reply(self, sequence: int, timeout: float) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            magic, body = self._recv_frame(deadline)
            if (magic & 0xFF0000FF) != 0x00020000 and magic not in (0x0002013F, 0x0001013F):
                # Unknown channel frame; keep draining until the RPC reply.
                continue
            obj, _binary = _split_body(body)
            if obj is None:
                continue
            if sequence is not None and obj.get("sequence") not in (sequence, None):
                continue
            return obj

    # -- session ---------------------------------------------------------
    def connect(self) -> None:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        raw = socket.create_connection((self.host, PORT), timeout=self.timeout)
        try:
            sni = self.serial or self.host
            self._sock = ctx.wrap_socket(raw, server_hostname=sni)
        except Exception:
            raw.close()
            raise
        self._sock.settimeout(self.timeout)
        self._handshake()

    def _handshake(self) -> None:
        user = b"bblp".ljust(8, b"\0")
        code = self.access_code.encode("ascii", errors="replace")[:8].ljust(8, b"\0")
        self._send_frame(MAGIC_LOGIN, user + code)
        # Login ack: header + 4 zero bytes (the header's magic is 0x0001013f).
        deadline = time.monotonic() + max(5.0, self.timeout)
        while True:
            magic, _body = self._recv_frame(deadline)
            if magic == 0x0001013F or (magic & 0x00FF0000) == 0x00010000:
                break

        pid = f"{self._frame_seq & 0xFFFFFFFF:08x}"
        setup = {
            "sequence": 0,
            "mtype": MTYPE_CTRL_SETUP,
            "req": {"t_av": 1, "mtype": MTYPE_CTRL_JSON, "peer_t": 3, "pid": pid, "ver": "02.03.00.00"},
        }
        self._send_frame(MAGIC_CTRL, json.dumps(setup, separators=(",", ":")).encode("ascii"))
        deadline = time.monotonic() + max(5.0, self.timeout)
        while True:
            magic, body = self._recv_frame(deadline)
            obj, _binary = _split_body(body)
            if obj is not None and obj.get("mtype") == MTYPE_CTRL_SETUP:
                if obj.get("result") not in (0, None):
                    raise TunnelError(f"tunnel setup refused: result={obj.get('result')}")
                break

    def close(self) -> None:
        sock, self._sock = self._sock, None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    def _next_cmd(self) -> int:
        seq = self._cmd_seq
        self._cmd_seq += 1
        return seq

    # -- operations ------------------------------------------------------
    def media_ability(self) -> dict[str, Any]:
        seq = self._next_cmd()
        self._send_ctrl({"cmdtype": CMD_ABILITY, "sequence": seq, "req": {"peer": "studio", "api_version": 2}})
        reply = self._read_json_reply(seq, 15.0)
        if reply.get("result") not in (RESULT_OK, None):
            raise TunnelError(f"media_ability failed result={reply.get('result')}")
        rep = reply.get("reply")
        return rep if isinstance(rep, dict) else {}

    def delete_file(self, remote_name: str, storage: str = "emmc") -> None:
        seq = self._next_cmd()
        self._send_ctrl({"cmdtype": CMD_DELETE, "sequence": seq, "req": {"delete": [remote_name], "storage": storage}})
        reply = self._read_json_reply(seq, 30.0)
        if reply.get("result") not in (RESULT_OK, RESULT_CONTINUE, RESULT_ACCEPTED):
            raise TunnelError(f"tunnel delete failed result={reply.get('result')}")

    def upload_file(
        self,
        local_path: Path,
        remote_name: str,
        storage: str = "emmc",
        progress_callback: Callable[[int, int], None] | None = None,
        deadline_seconds: float = 600.0,
    ) -> None:
        """Chunked pipelined upload (cmdtype=5), as stock Studio does on :6000."""
        total = local_path.stat().st_size
        digest = hashlib.md5()
        with open(local_path, "rb") as fh:
            while True:
                block = fh.read(1024 * 1024)
                if not block:
                    break
                digest.update(block)
        file_md5 = digest.hexdigest().lower()

        seq = self._next_cmd()
        init_req = {"type": "model", "storage": storage, "path": remote_name, "total": total}
        self._send_ctrl({"cmdtype": CMD_UPLOAD, "sequence": seq, "req": init_req})
        reply = self._read_json_reply(seq, 30.0)
        result = reply.get("result")
        if result not in (RESULT_CONTINUE, RESULT_ACCEPTED):
            raise TunnelError(f"tunnel upload init failed result={result}")
        rep = reply.get("reply") or {}
        chunk_kb = int(rep.get("chunk_size") or 0)
        offset = int(rep.get("offset") or 0)
        if chunk_kb <= 0:
            raise TunnelError("tunnel upload init reply missing chunk_size")
        chunk_size = chunk_kb * 1024

        assert self._sock is not None
        deadline = time.monotonic() + max(60.0, deadline_seconds)
        frag_id = 0
        sent = offset
        if progress_callback:
            progress_callback(sent, total)
        with open(local_path, "rb") as fh:
            fh.seek(offset)
            while offset < total:
                chunk = fh.read(min(chunk_size, total - offset))
                if not chunk:
                    break
                if time.monotonic() > deadline:
                    raise UploadCancelledTunnel(f"tunnel upload exceeded its {deadline_seconds:.0f}s deadline")
                req: dict[str, Any] = {"frag_id": frag_id, "offset": offset, "size": len(chunk)}
                end = offset + len(chunk)
                if end >= total:
                    req["file_md5"] = file_md5
                head = json.dumps(
                    {"mtype": MTYPE_CTRL_JSON, "cmdtype": CMD_UPLOAD, "sequence": seq, "req": req},
                    separators=(",", ":"),
                ).encode("utf-8")
                payload = head + b"\n\n" + chunk
                self._send_frame(MAGIC_CTRL, payload)
                offset = end
                sent = offset
                frag_id += 1
                if progress_callback:
                    progress_callback(sent, total)

        # Pipeline rules: do not poll between chunks; read one terminal reply.
        read_deadline = max(deadline, time.monotonic() + 120.0)
        while True:
            magic, body = self._recv_frame(read_deadline)
            obj, _binary = _split_body(body)
            if obj is None:
                continue
            if obj.get("sequence") not in (seq, None):
                continue
            res = obj.get("result")
            if res == RESULT_CONTINUE:
                continue
            if res in (RESULT_OK, RESULT_ACCEPTED):
                return
            raise TunnelError(f"tunnel upload failed result={res}")


# ---------------------------------------------------------------------------
# Async wrappers / capability cache
# ---------------------------------------------------------------------------

_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="bambu-tunnel")

_ability_cache: dict[tuple[str, str], tuple[float, bool]] = {}
_ability_lock = threading.Lock()
_ABILITY_OK_TTL = 600.0
_ABILITY_FAIL_TTL = 60.0


def _upload_deadline(local_path: Path) -> float:
    try:
        size = local_path.stat().st_size
    except OSError:
        size = 0
    # ~1 MB/s floor plus generous slack; tunnel transfers are local and fast.
    return max(120.0, size / (1024 * 1024) * 30.0 + 60.0)


async def tunnel_upload_available(
    ip_address: str,
    access_code: str,
    serial: str | None,
    *,
    force: bool = False,
) -> bool:
    """Whether the printer's :6000 service advertises internal eMMC upload.

    Cached per (ip, serial): 10 min positive, 1 min negative. Never raises.
    """
    key = (ip_address, serial or "")
    now = time.monotonic()
    if not force:
        with _ability_lock:
            hit = _ability_cache.get(key)
            if hit and hit[0] > now:
                return hit[1]

    def _probe() -> bool:
        client = TunnelClient(ip_address, access_code, serial=serial, timeout=8.0)
        try:
            client.connect()
            ability = client.media_ability()
            storages = ability.get("upload_storage") or []
            return "emmc" in [str(s).lower() for s in storages]
        finally:
            client.close()

    try:
        loop = asyncio.get_running_loop()
        ok = await loop.run_in_executor(_executor, _probe)
    except Exception as exc:  # noqa: BLE001 - probe must never break dispatch
        logger.debug("Tunnel capability probe failed for %s: %s", ip_address, exc)
        ok = False

    with _ability_lock:
        _ability_cache[key] = (now + (_ABILITY_OK_TTL if ok else _ABILITY_FAIL_TTL), ok)
    return ok


async def tunnel_upload_async(
    ip_address: str,
    access_code: str,
    serial: str | None,
    local_path: Path,
    remote_name: str,
    *,
    storage: str = "emmc",
    progress_callback: Callable[[int, int], None] | None = None,
    timeout: float | None = None,
) -> tuple[bool, str | None]:
    """Upload one file to internal storage over :6000. Returns (ok, error)."""
    deadline = timeout if timeout is not None else _upload_deadline(local_path)

    def _work() -> None:
        client = TunnelClient(ip_address, access_code, serial=serial, timeout=15.0)
        try:
            client.connect()
            client.upload_file(
                local_path,
                remote_name,
                storage=storage,
                progress_callback=progress_callback,
                deadline_seconds=deadline,
            )
        finally:
            client.close()

    try:
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(_executor, _work)
        return True, None
    except UploadCancelledTunnel as exc:
        return False, str(exc)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Tunnel upload failed for %s (%s): %s", ip_address, remote_name, exc)
        return False, f"Internal-storage upload failed: {exc}"


async def tunnel_delete_async(
    ip_address: str,
    access_code: str,
    serial: str | None,
    remote_name: str,
    *,
    storage: str = "emmc",
    timeout: float = 60.0,
) -> bool:
    """Best-effort delete of a file from internal storage. Never raises."""
    def _work() -> None:
        client = TunnelClient(ip_address, access_code, serial=serial, timeout=10.0)
        try:
            client.connect()
            client.delete_file(remote_name, storage=storage)
        finally:
            client.close()

    try:
        loop = asyncio.get_running_loop()
        await asyncio.wait_for(loop.run_in_executor(_executor, _work), timeout=timeout)
        return True
    except Exception as exc:  # noqa: BLE001
        logger.debug("Tunnel delete failed for %s (%s): %s", ip_address, remote_name, exc)
        return False
