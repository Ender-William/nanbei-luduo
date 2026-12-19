"""按指定路径同步单个对象，无需预先下载整套数据。"""
import tempfile
import unittest
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from luduo_sync import feed
from luduo_sync.store import DataError, Store, digest


class SingleFileTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = Store(self.root / "public")
        self.data = self.root / "published"
        self.data.write_bytes(b"expected" * 512)
        self.item = self.cache.put(self.data, "tool/windows.zip", "tool")
        self.data.write_bytes(b"other")
        self.other = self.cache.put(self.data, "tool/images.tar", "tool")
        self.pin = self.cache.commit([self.item, self.other])
        server = feed.serve(self.cache, 0)
        self.base = f"http://127.0.0.1:{server.server_port}"
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.dest = self.root / "单独 下载" / "map.zip"

    def request(self, **kw):
        return feed.file(self.base, self.item["path"], self.dest, **kw)

    def test_only_one_object_resume_and_no_change(self):
        self.assertEqual(self.request(check_only=True)["state"], "missing")
        self.assertFalse(self.dest.parent.exists())
        part = self.dest.parent / ".partial" / (self.item["sha256"] + ".part")
        part.parent.mkdir(parents=True)
        part.write_bytes(b"expected" * 37)
        with patch.object(feed, "download", wraps=feed.download) as request:
            result = self.request(pin=self.pin)
            self.assertEqual(request.call_count, 1)
            self.assertTrue(request.call_args.args[0].endswith("/objects/" + self.item["sha256"]))
            self.assertEqual(result["state"], "downloaded")
            self.assertEqual(self.request()["state"], "current")
            self.assertEqual(request.call_count, 1)
        self.assertEqual(digest(self.dest), self.item["sha256"])
        self.assertFalse(part.exists())

    def test_refuse_wrong_digest_unknown_path_and_conflicting_file(self):
        with self.assertRaises(DataError):
            self.request(pin="1" * 64)
        with self.assertRaises(DataError):
            feed.file(self.base, "maps/unknown", self.dest)
        self.dest.parent.mkdir()
        self.dest.write_bytes(b"mine")
        self.assertEqual(self.request(check_only=True)["state"], "different")
        with self.assertRaises(DataError):
            self.request()
        self.assertEqual(self.dest.read_bytes(), b"mine")

    def test_changed_feed_does_not_publish(self):
        original = feed.download

        def swap(*args):
            original(*args)
            self.cache.commit([self.other])

        with patch.object(feed, "download", swap), self.assertRaises(DataError):
            self.request()
        self.assertFalse(self.dest.exists())
