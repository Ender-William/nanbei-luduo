"""最小只读镜像服务。仅提供当前索引和索引引用的文件，不挂载工作目录。"""
from __future__ import annotations

import hashlib
import io
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote

from .bundle import find_bundle
from .http import BUFFER
from .store import INDEX, DataError, Store, decode_index


def _range(header: str, size: int) -> tuple[int, int]:
    match = re.fullmatch(r"bytes=(\d{0,16})-(\d{0,16})", header)
    if not match or not any(match.groups()):
        raise DataError("范围无效")
    start, end = match.groups()
    if not start:
        start, end = max(0, size - int(end)), size - 1
    lower, upper = int(start), min(int(end), size - 1) if end != "" else size - 1
    if not 0 <= lower <= upper:
        raise DataError("范围超出文件")
    return lower, upper


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, address, store):
        self.store = store
        super().__init__(address, _ReadOnly)


class _ReadOnly(BaseHTTPRequestHandler):
    server_version = "Nanbei-Luduo"
    sys_version = ""
    timeout = 30

    def log_message(self, *args):
        # 这里不记录客户端或 URL 信息。
        pass

    def do_HEAD(self):
        self._serve(head=True)

    def do_GET(self):
        self._serve(head=False)

    def _resolve(self):
        store = self.server.store
        raw = store.read_index()
        entries = decode_index(raw)
        if self.path == "/bundle.zip":
            return find_bundle(store, raw)
        if self.path == "/" + INDEX:
            return io.BytesIO(raw), dict(path=INDEX, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
        for item in entries:
            if self.path not in ("/objects/" + item["sha256"], "/files/" + item["path"]):
                continue
            path = store.blob(item)
            if not path.is_file() or path.stat().st_size != item["bytes"]:
                raise DataError("对象暂不可用")
            return path.open("rb"), item
        return None, None

    def _serve(self, *, head: bool):
        try:
            file, item = self._resolve()
        except (DataError, OSError):
            return self.send_error(503)
        if file is None:
            return self.send_error(404)
        try:
            with file:
                self._respond(file, item, head)
        except (OSError, ConnectionError):
            self.close_connection = True

    def _respond(self, file, item: dict, head: bool):
        total = item["bytes"]
        etag = '"' + item["sha256"] + '"'
        if self.headers.get("If-None-Match") in (etag, "*"):
            self.send_response(304)
            self.send_header("ETag", etag)
            self.end_headers()
            return
        partial = self.headers.get("Range") and self.headers.get("If-Range", etag) == etag
        try:
            start, end = _range(self.headers["Range"], total) if partial else (0, total - 1)
        except DataError:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{total}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(206 if partial else 200)
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self._headers(item, etag, end - start + 1)
        if not head:
            file.seek(start)
            self._stream(file, end - start + 1)

    def _headers(self, item, etag, length):
        self.send_header("ETag", etag)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(length))
        if item.get("kind") == "map":
            self.send_header("X-Map-Package-Version", quote(item.get("version", ""), safe="._-"))
            self.send_header("X-Map-Package-SHA256", item["sha256"])
        if self.path == "/" + INDEX:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        else:
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="' + item["path"].split("/")[-1] + '"')
        self.end_headers()

    def _stream(self, file, length: int):
        while length:
            block = file.read(min(BUFFER, length))
            if not block:
                return
            self.wfile.write(block)
            length -= len(block)


def serve(store: Store, port: int = 5198):
    """只绑定本机，生产环境由反向代理终止 HTTPS。"""
    store.verify()
    return _Server(("127.0.0.1", port), store)
