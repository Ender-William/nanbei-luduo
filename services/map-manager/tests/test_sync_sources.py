"""上游资料与派生数据同步，测试完全使用本地服务。"""
import gzip
import tempfile
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from luduo_sync.sources import Source, check, parse_plan, sync, validate_source
from luduo_sync.store import DataError, Store
from test_sync_http import Origin


class SourceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = Store(self.root)

    def test_inclusive_exclusive_grid_names_and_reuse(self):
        plan = {"osm": {"XYZ": "https://download.geofabrik.de/europe/monaco-latest.osm.pbf"},
                "terrain": {"bounds": [[-0.2, -1, 1, 0.5], [0, 0, 0.5, 1]]},
                "groups": ["reference", "catalog", "fonts"]}
        result = {s.path: s for s in parse_plan(plan)}
        cells = {p for p in result if p.startswith("terrain/")}
        self.assertEqual(cells, {"terrain/S01W001.hgt.gz", "terrain/S01E000.hgt.gz",
                                 "terrain/N00W001.hgt.gz", "terrain/N00E000.hgt.gz"})
        self.assertIn("/skadi/S01/S01W001.hgt.gz", result["terrain/S01W001.hgt.gz"].url)
        self.assertIn("osm/XYZ.osm.pbf", result)
        self.assertIn("sources/natural_earth_vector.sqlite.zip", result)
        self.assertIn("sources/water-polygons-split-3857.zip", result)
        self.assertIn("sources/lake_centerline.shp.zip", result)
        self.assertIn("catalog/countries.json", result)
        self.assertIn("fonts/02_droidsans-fallback.ttf", result)

    def test_bad_input_fails_before_writing(self):
        for invalid in [{}, {"osm": {"ABC": "https://bad/file.exe"}}, {"groups": ["typo"]},
                        {"osm": {"a": "https://token@abc/f.pbf"}}, {"wrong": 1},
                        {"terrain": {"bounds": [[0, 0, 1, 95]]}}, {"terrain": {"bounds": [[]]}},
                        {"terrain": {"bounds": [[-170, -80, 170, 80]]}}]:
            with self.subTest(plan=invalid), self.assertRaises(DataError):
                parse_plan(invalid)

    def test_empty_or_html_files_do_not_become_map_sources(self):
        path = self.root / "part"
        for name in ["catalog/foo.json", "osm/X.osm.pbf", "terrain/x.hgt.gz",
                     "sources/water.zip", "fonts/font.ttf"]:
            path.write_bytes(b"<!doctype html><title>sign in</title>")
            with self.subTest(name=name), self.assertRaises(DataError):
                validate_source(name, path)
        path.write_bytes(gzip.compress(bytes(1201 * 1201 * 2)))
        validate_source("terrain/N00E000.hgt.gz", path)

    def test_anonymous_updates_cache_and_offline_repair(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        server.seen = []
        server.body = b'{"v":1}'
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"
        rows = [Source("catalog/one.json", base + "/data")]
        self.assertEqual(check(self.cache, rows)[0]["state"], "missing")
        rev = sync(self.cache, rows)
        self.assertEqual(check(self.cache, rows)[0]["state"], "current")
        server.seen.clear()
        self.assertEqual(rev, sync(self.cache, rows))
        self.assertFalse(any(method == "GET" for method, *_ in server.seen))
        active = self.cache.blob(self.cache.entries()[0])
        active.write_bytes(b"corrupt")
        self.assertEqual(check(self.cache, rows)[0]["state"], "corrupt")
        self.assertEqual(rev, sync(self.cache, rows))
        self.assertEqual(active.read_bytes(), server.body)
        server.body = b'{"v":20}'
        self.assertEqual(check(self.cache, rows)[0]["state"], "update")
        before = self.cache.entries()
        down = rows + [Source("catalog/unavailable.json", base + "/no-auth")]
        self.assertEqual(check(self.cache, down)[1]["state"], "unreachable")
        with self.assertRaises(DataError):
            sync(self.cache, down)
        self.assertEqual(self.cache.verify(), before)
        self.assertNotEqual(rev, sync(self.cache, rows))
