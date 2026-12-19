"""部署方使用索引创建原料计划，地图组件不会暴露安装区域选择。"""
import json
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

from luduo_sync import extracts
from luduo_sync.providers import parse_plan
from luduo_sync.store import DataError, Store


def feature(name="monaco", url=None):
    return {"type": "Feature", "properties": {
        "id": name, "name": name.title(), "parent": "europe", "iso3166-1:alpha2": ["MC"],
        "urls": {"pbf": url or f"https://download.geofabrik.de/europe/{name}-latest.osm.pbf"}},
        "geometry": {"type": "MultiPolygon", "coordinates": [
            [[[7.2, 43.73], [7.3, 43.84], [7.4, 43.73], [7.2, 43.73]]],
            [[[6.9, 43.72], [6.98, 43.74], [6.99, 43.73], [6.9, 43.72]]]]}}


class ExtractsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = Store(self.root / "inputs")
        self.out = self.root / "new.toml"
        self.pin = self.seed([feature(), feature("us/california")])

    def seed(self, rows):
        path = self.root / "data"
        path.write_text(json.dumps({"type": "FeatureCollection", "features": rows}), "utf8")
        return self.cache.commit([self.cache.put(path, "catalog/geofabrik.json", "source")])

    def test_local_search_and_usable_toml(self):
        with patch("socket.socket", side_effect=AssertionError):
            found = extracts.search(self.cache, "MONa", self.pin)
            self.assertEqual(found["sha256"], self.pin)
            self.assertEqual(found["items"][0]["bounds"], [6.9, 43.72, 7.4, 43.84])
            self.assertEqual(len(extracts.search(self.cache, "mc")["items"]), 2)
            self.assertEqual(extracts.search(self.cache, "nowhere")["items"], [])
            extracts.plan(self.cache, ["MC=monaco", "US_CA=us/california"], self.out, terrain=True)
        rows = parse_plan(tomllib.loads(self.out.read_text("utf8")))
        files = {item.path for item in rows}
        self.assertIn("osm/US_CA.osm.pbf", files)
        self.assertIn("osm/MC.osm.pbf", files)
        self.assertIn("terrain/N43E006.hgt.gz", files)
        self.assertIn("terrain/N43E007.hgt.gz", files)
        self.assertIn("fonts/07_roboto_medium.ttf", files)
        self.assertIn("sources/water-polygons-split-3857.zip", files)
        self.assertIn("catalog/geofabrik.json", files)
        before = self.out.read_bytes()
        with self.assertRaises((DataError, FileExistsError)):
            extracts.plan(self.cache, ["MC=monaco"], self.out)
        self.assertEqual(self.out.read_bytes(), before)

    def test_source_id_and_origin_are_not_trusted(self):
        for url in ("https://external.net/file.osm.pbf", "https://bad@download.geofabrik.de/x.osm.pbf",
                    "https://download.geofabrik.de/x.osm.pbf?token=bad"):
            self.seed([feature(url=url)])
            with self.subTest(url=url), self.assertRaises(DataError):
                extracts.plan(self.cache, ["MC=monaco"], self.out)
            self.assertFalse(self.out.exists())

    def test_bad_revision_broken_geometry_and_unknown_codes(self):
        with self.assertRaises(DataError):
            extracts.search(self.cache, "", "0" * 64)
        for specs in (["MC=unknown"], ["MC=monaco", "mc=us/california"], ["..=monaco"], [], ["wrong"]):
            with self.subTest(specs=specs), self.assertRaises(DataError):
                extracts.plan(self.cache, specs, self.out)
            self.assertFalse(self.out.exists())
        wrong = feature()
        wrong["geometry"]["coordinates"] = [[]]
        self.seed([wrong])
        with self.assertRaises(DataError):
            extracts.search(self.cache)
        self.seed([feature(), feature()])
        with self.assertRaises(DataError):
            extracts.search(self.cache)
