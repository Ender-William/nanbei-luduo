"""一个可选上游不可访问时，显式选取的其余原料仍可独立同步。"""
import tempfile
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from luduo_sync import sources
from luduo_sync.store import DataError, Store
from test_sync_http import Origin


class SourceSelectionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = Store(self.root / "cache")
        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        server.body = b'{"rev": 1}'
        server.seen = []
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/"
        self.server = server
        self.plan = [sources.Source("osm/doc.json", url + "data"),
                     sources.Source("catalog/a.json", url + "data"),
                     sources.Source("catalog/b.json", url + "no-auth")]

    def test_partial_sync_never_attempts_unrelated_sources_or_removes_them(self):
        sources.sync(self.cache, self.plan[:2])
        old = self.cache.entries()
        self.server.seen.clear()
        self.server.body = b'{"rev": 2, "extra": true}'
        selection = ["osm/"]
        rows = sources.check(self.cache, self.plan, select=selection)
        self.assertEqual([(r["path"], r["state"]) for r in rows], [("osm/doc.json", "update")])
        pin = sources.sync(self.cache, self.plan, select=selection)
        current = self.cache.verify()
        self.assertEqual(len(current), 2)
        self.assertEqual(current[0], old[0])
        self.assertNotEqual(current[1], old[1])
        self.assertEqual(sources.sync(self.cache, self.plan, select=["osm/doc.json", "osm/"]), pin)
        self.assertFalse(any(url == "/no-auth" for _, url, _ in self.server.seen))
        self.assertEqual([r["state"] for r in sources.check(self.cache, self.plan)],
                         ["current", "update", "unreachable"])
        with self.assertRaises(DataError):
            sources.sync(self.cache, self.plan, select=["catalog/"])
        self.assertEqual(self.cache.verify(), current)

    def test_bad_selection_never_writes_or_requests(self):
        for bad in [[""], ["omitted"], ["osm"], ["osm/../"], ["catalog/a.json", "unknown/"], ["*"]]:
            with self.subTest(query=bad), self.assertRaises(DataError):
                sources.sync(self.cache, self.plan, select=bad)
        self.assertFalse(self.cache.root.exists())
        self.assertFalse(self.server.seen)

    def test_selecting_one_known_file_can_bootstrap_an_empty_cache(self):
        sources.sync(self.cache, self.plan, select=["catalog/a.json"])
        self.assertEqual([r["path"] for r in self.cache.verify()], ["catalog/a.json"])
        self.assertEqual([r["state"] for r in sources.check(self.cache, self.plan[:2])], ["missing", "current"])
        sources.sync(self.cache, self.plan[:1])
        self.assertEqual([r["path"] for r in self.cache.verify()], ["osm/doc.json"])
