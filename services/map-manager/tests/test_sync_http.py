"""使用本机匿名 HTTP 模拟上游，覆盖 Range 和数据损坏。"""
import hashlib
import tempfile
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from luduo_sync.http import Remote, check_url, download, probe
from luduo_sync.store import DataError


class Origin(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.respond()

    def do_GET(self):
        self.respond()

    def log_message(self, *args):
        pass

    def respond(self):
        self.server.seen.append((self.command, self.path, dict(self.headers)))
        if self.path == "/moved":
            self.send_response(302)
            self.send_header("Location", "/data")
            self.end_headers()
            return
        if self.path == "/no-head" and self.command == "HEAD":
            return self.send_error(405)
        if self.path == "/no-auth":
            return self.send_error(401)
        self.file_response()

    def file_response(self):
        body = self.server.body
        header = self.headers.get("Range")
        partial = header and self.path != "/full"
        self.send_response(206 if partial else 200)
        self.send_header("Set-Cookie", "secret=forbidden")
        if self.path != "/unknown":
            stale = self.path == "/cached" and self.headers.get("Cache-Control") != "no-cache"
            earlier = self.command == "GET" and (self.path == "/changed" or stale)
            self.send_header("ETag", '"old"' if earlier else '"v1"')
        if partial:
            start, end = header.split("=")[1].split("-")
            first = int(start) + int(self.path == "/bad-range")
            last = int(end) if end else len(body) - 1
            last = min(last, len(body) - 1)
            self.send_header("Content-Range", f"bytes {first}-{last}/{len(body)}")
            body = body[first:last + 1]
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command == "GET":
            if self.path == "/cut" and not header:
                body = body[:3]
            self.wfile.write(body)


class AnonymousTransportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        server.body = b"abcdef012345"
        cls.server = server
        cls.base = "http://127.0.0.1:" + str(server.server_port)
        cls.sha = hashlib.sha256(server.body).hexdigest()
        Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)

    def setUp(self):
        self.server.seen = []
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.part = Path(folder.name) / "test.part"

    def test_revalidate_separate_head_and_body_caches_without_accepting_a_different_object(self):
        url = self.base + "/cached"
        info = probe(url)
        self.assertEqual(download(url, self.part, info), info)
        self.assertEqual(self.part.read_bytes(), self.server.body)
        self.assertEqual(self.server.seen[0][2].get("Cache-Control"), "no-cache")
        self.assertEqual(self.server.seen[-1][2].get("Cache-Control"), "no-cache")
        self.part.write_bytes(self.server.body[:2])
        self.assertEqual(download(url, self.part, info), info)
        with self.assertRaisesRegex(DataError, "版本已变化"):
            download(self.base + "/changed", self.part, info)

    def test_header_and_fallback_probe(self):
        info = probe(self.base + "/no-head")
        self.assertEqual(info.size, len(self.server.body))
        self.assertEqual(info.etag, '"v1"')
        self.assertEqual(self.server.seen[-1][2]["Range"], "bytes=0-0")
        self.assertEqual(probe(self.base + "/moved"), info)
        with self.assertRaises(DataError):
            probe(self.base + "/no-auth")

    def test_check_does_not_mistake_equal_length_for_current(self):
        info = probe(self.base + "/unknown")
        self.assertEqual(info.compare({"bytes": info.size}), "unknown")
        self.assertEqual(info.compare({"bytes": info.size + 1}), "update")
        self.assertEqual(Remote(50, '"a"').compare({"bytes": 50, "etag": '"a"'}), "current")
        self.assertEqual(Remote(50, '"b"').compare({"bytes": 50, "etag": '"a"'}), "update")

    def test_resume_and_no_cookie_or_auth(self):
        self.part.write_bytes(self.server.body[:4])
        info = probe(self.base + "/data")
        download(self.base + "/data", self.part, info, self.sha)
        self.assertEqual(self.part.read_bytes(), self.server.body)
        last = self.server.seen[-1][2]
        self.assertEqual((last["Range"], last["If-Range"]), ("bytes=4-", '"v1"'))
        for _, _, headers in self.server.seen:
            self.assertTrue({"Authorization", "Proxy-Authorization", "Cookie"}.isdisjoint(headers))
            self.assertEqual(headers["Accept-Encoding"], "identity")

    def test_bounded_segments_are_pinned_to_one_entity(self):
        with patch("luduo_sync.http.SEGMENT", 5):
            download(self.base + "/data", self.part, Remote(12, '"v1"'), self.sha)
        self.assertEqual(self.part.read_bytes(), self.server.body)
        self.assertEqual([h["Range"] for _, _, h in self.server.seen],
                         ["bytes=0-4", "bytes=5-9", "bytes=10-11"])
        self.assertTrue(all(h["If-Range"] == '"v1"' for _, _, h in self.server.seen))

    def test_origin_ignoring_ranges_restarts_from_zero(self):
        self.part.write_bytes(b"bad")
        download(self.base + "/full", self.part, Remote(12), self.sha)
        self.assertEqual(self.part.read_bytes(), self.server.body)

    def test_stalled_transfer_keeps_received_bytes_and_requests_the_next_range(self):
        times = iter([0, 60, 60, 60, 60])
        with patch("luduo_sync.http.BUFFER", 3), patch("luduo_sync.http.SEGMENT", 9), \
                patch("luduo_sync.http._now", side_effect=lambda: next(times, 60)):
            download(self.base + "/data", self.part, Remote(12, '"v1"'), self.sha)
        self.assertEqual(self.part.read_bytes(), self.server.body)
        self.assertTrue(self.server.seen[1][2]["Range"].startswith("bytes=3-"))

    def test_response_cannot_change_pinned_identity(self):
        with self.assertRaises(DataError):
            download(self.base + "/data", self.part, Remote(12, '"outdated"'))
        self.assertFalse(self.part.exists())

    def test_cut_response_resumes(self):
        download(self.base + "/cut", self.part, Remote(12), self.sha)
        self.assertEqual(self.part.read_bytes(), self.server.body)
        self.assertEqual(self.server.seen[-1][2]["Range"], "bytes=3-")

    def test_refuse_incorrect_offset_or_size_or_digest(self):
        self.part.write_bytes(b"ab")
        with self.assertRaises(DataError):
            download(self.base + "/bad-range", self.part, Remote(12), self.sha)
        with self.assertRaises(DataError):
            download(self.base + "/data", self.part, Remote(9), self.sha)
        with self.assertRaises(DataError):
            download(self.base + "/data", self.part, Remote(12), "f" * 64)
        self.assertFalse(self.part.exists())

    def test_anonymous_urls_only(self):
        for bad in ["http://example.org/path", "ftp://host/s", "https://a:b@host/file",
                    "https://host/data?secret=x", "https://a/#key", "https://host:88888/t",
                    "https://tile.openstreetmap.org/0/0/0", "https://a.tile.openstreetmap.org/",
                    "https://host/file\n", "file:///app"]:
            with self.subTest(url=bad), self.assertRaises(DataError):
                check_url(bad)
