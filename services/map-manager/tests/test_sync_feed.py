"""无账户的静态分发、版本检查和断点同步。"""
import hashlib
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from luduo_sync.feed import check_feed, pull, serve
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store
from test_sync_publish import make_map


class FeedTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.remote, self.local = (Store(self.root / s) for s in ("feed", "cache"))
        self.maps = self.root / "maps"
        make_map(self.maps, "v1")
        make_map(self.maps, "v1", "B")
        self.fingerprint = publish(self.remote, self.maps)
        server = serve(self.remote, port=0)
        self.base = f"http://127.0.0.1:{server.server_port}"
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def get(self, path, method="GET", **headers):
        request = urllib.request.Request(self.base + path, method=method, headers=headers)
        return urllib.request.urlopen(request, timeout=5)

    def test_no_paths_outside_active_index_or_writes(self):
        other = self.remote.put(self.maps / "A/manifest.json", "not/listed", "source")
        for path in ["/.env", "/.data-write.lock", "/../maps/A/manifest.json", "/",
                     "/objects/" + other["sha256"], "/index.json?token=x"]:
            with self.subTest(path=path), self.assertRaises(urllib.error.HTTPError) as raised:
                self.get(path)
            self.assertEqual(raised.exception.code, 404)
            raised.exception.close()
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.get("/index.json", method="POST")
        self.assertIn(raised.exception.code, (405, 501))
        raised.exception.close()

    def test_anonymous_conditional_header_and_range(self):
        with self.get("/index.json") as r:
            self.assertEqual(hashlib.sha256(r.read()).hexdigest(), self.fingerprint)
            self.assertEqual(r.headers["ETag"], '"' + self.fingerprint + '"')
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.get("/index.json", **{"If-None-Match": '"' + self.fingerprint + '"'})
        self.assertEqual(raised.exception.code, 304)
        raised.exception.close()
        item = self.remote.entries()[0]
        path = "/objects/" + item["sha256"]
        with self.get(path, method="HEAD") as r:
            self.assertEqual((int(r.headers["Content-Length"]), r.read()), (item["bytes"], b""))
        with self.get(path, Range="bytes=3-6") as r:
            self.assertEqual(r.status, 206)
            self.assertEqual(r.read(), self.remote.blob(item).read_bytes()[3:7])
            self.assertEqual(r.headers["Content-Range"], f"bytes 3-6/{item['bytes']}")
        with self.get(path, Range="bytes=2-", **{"If-Range": '"old"'}) as r:
            self.assertEqual(r.status, 200)
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.get(path, Range="bytes=100000-")
        self.assertEqual(raised.exception.code, 416)
        raised.exception.close()

    def test_only_fetch_changed_or_damaged_files_and_verify_pin(self):
        statuses = lambda: [item["state"] for item in check_feed(self.local, self.base)["items"]]
        self.assertEqual(statuses(), ["missing", "missing"])
        with self.assertRaises(DataError):
            pull(self.local, self.base, pin="1" * 64)
        self.assertFalse(self.local.root.joinpath("index.json").exists())
        self.assertEqual(pull(self.local, self.base, pin=self.fingerprint), self.fingerprint)
        self.assertEqual(statuses(), ["current", "current"])
        with patch("luduo_sync.feed.download", side_effect=AssertionError("不应下载")):
            pull(self.local, self.base)
        make_map(self.maps, "v2")
        publish(self.remote, self.maps)
        self.assertEqual(statuses(), ["update", "current"])
        pull(self.local, self.base)
        self.local.blob(self.local.entries()[0]).write_bytes(b"corrupt")
        self.assertEqual(statuses(), ["corrupt", "current"])
        pull(self.local, self.base)
        self.assertEqual(statuses(), ["current", "current"])

    def test_changed_data_or_index_in_transit_never_replaces_good_snapshot(self):
        pull(self.local, self.base)
        before = self.local.verify()
        make_map(self.maps, "v3")
        publish(self.remote, self.maps)
        path = self.remote.blob(self.remote.entries()[0])
        path.write_bytes(bytes(path.stat().st_size))
        with self.assertRaises(DataError):
            pull(self.local, self.base)
        self.assertEqual(before, self.local.verify())
