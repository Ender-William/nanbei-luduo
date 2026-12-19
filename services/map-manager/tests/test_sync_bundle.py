"""单文件离线介质，内容和当前索引绑定。"""
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from threading import Thread

from luduo_sync.bundle import bundle
from luduo_sync.feed import serve
from luduo_sync.publish import publish
from luduo_sync.store import Store, digest
from test_sync_publish import make_map


class BundleTest(unittest.TestCase):
    def test_archive_whitelist_round_trip_and_stale_publication(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            feed = Store(root / "cache")
            make_map(root / "data")
            pin = publish(feed, root / "data")
            old = feed.put(root / "data/A/search.json", "private", "source")
            (feed.root / ".env").write_text("must stay private", "utf8")
            entry = bundle(feed)
            archive = Path(entry["path"])
            self.assertEqual(digest(archive), entry["sha256"])
            self.assertEqual(entry["index_sha256"], pin)
            with zipfile.ZipFile(archive) as z:
                self.assertNotIn("objects/" + old["sha256"], z.namelist())
                self.assertNotIn(".env", z.namelist())
                self.assertIn("README.txt", z.namelist())
                key = "objects/" + feed.entries()[0]["sha256"]
                self.assertEqual(z.getinfo(key).compress_type, zipfile.ZIP_STORED)
                z.extractall(root / "transfer")
            self.assertEqual(Store(root / "transfer").verify(), feed.entries())
            server = serve(feed, 0)
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            Thread(target=server.serve_forever, daemon=True).start()
            url = f"http://127.0.0.1:{server.server_port}/bundle.zip"
            with urllib.request.urlopen(url, timeout=5) as response:
                self.assertEqual(response.read(), archive.read_bytes())
            make_map(root / "data", "v2")
            publish(feed, root / "data")
            with self.assertRaises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(url, timeout=5)
            self.assertEqual(exc.exception.code, 404)
            exc.exception.close()
