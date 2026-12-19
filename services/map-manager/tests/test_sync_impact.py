"""只重建使用到变化原料的制品，旧制品不冒充最新。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from luduo_manager.mapdata import revisions
from luduo_sync import impact, sources
from luduo_sync.http import Remote
from luduo_sync.store import DataError, Store
from test_sync_publish import make_map


class BuildStatusTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = Store(self.root / "cache")
        self.maps = self.root / "maps"
        self.display = self.root / "display"
        self.display.mkdir()
        self.osm = self.add("osm/MC.osm.pbf", b"map-v1")
        self.font = self.add("fonts/demo.ttf", b"font")
        self.pin = self.cache.commit([self.osm, self.font])
        self.record(make_map(self.maps) / "manifest.json", self.osm)
        self.record(self.display / "display-sources.json", self.font)

    def add(self, path, content):
        src = self.root / "part"
        src.write_bytes(content)
        return self.cache.put(src, path, "source", url="https://example.org/" + path, etag='"1"')

    def record(self, path, row):
        data = json.loads(path.read_bytes()) if path.exists() else {}
        data.update(source_files={row["path"]: row["sha256"]}, source_index_sha256=self.pin)
        path.write_text(json.dumps(data), "utf8")

    def states(self, pin=None):
        with patch("socket.socket", side_effect=AssertionError):
            result = impact.report(self.cache, self.maps, self.display, pin)
        return [(i["path"], i["state"]) for i in result["items"]]

    def test_only_dependencies_matter_not_overall_revision(self):
        self.assertEqual(self.states(self.pin), [("maps/A.zip", "current"), ("resources/display.zip", "current")])
        new = self.add("catalog/geofabrik.json", b"new edition")
        self.cache.commit([new, self.osm, self.font])
        with self.assertRaises(DataError):
            self.states(self.pin)
        self.assertEqual(self.states(), [("maps/A.zip", "current"), ("resources/display.zip", "current")])
        self.cache.commit([self.add("osm/MC.osm.pbf", b"map-v2"), self.font])
        self.assertEqual(self.states(), [("maps/A.zip", "rebuild"), ("resources/display.zip", "current")])
        changed = impact.report(self.cache, self.maps)["items"][0]["dependencies"][0]
        self.assertEqual((changed["path"], changed["state"]), (self.osm["path"], "update"))

    def test_partial_corrupt_and_legacy_cannot_be_mistaken_for_current(self):
        self.cache.commit([self.osm])
        self.cache.blob(self.osm).write_bytes(b"broken")
        self.assertEqual(self.states(), [("maps/A.zip", "blocked"), ("resources/display.zip", "blocked")])
        rows = impact.report(self.cache, self.maps, self.display)["items"]
        self.assertEqual([i["dependencies"][0]["state"] for i in rows], ["corrupt", "missing"])
        current = make_map(self.root / "other", "v2")
        revisions.publish(current, self.maps / "A", "v2")
        (self.display / "display-sources.json").unlink()
        self.assertEqual(self.states(), [("maps/A.zip", "untracked"), ("resources/display.zip", "untracked")])
        with self.assertRaises(DataError):
            impact.report(self.cache)

    def test_plan_removals_reported_before_sync_without_deleting_local_objects(self):
        plan = [sources.Source(self.font["path"], self.font["url"])]
        with patch("luduo_sync.sources.probe", return_value=Remote(4, '"1"')):
            rows = sources.check(self.cache, plan)
        self.assertEqual([(r["path"], r["state"]) for r in rows],
                         [(self.font["path"], "current"), (self.osm["path"], "removed")])
        self.assertEqual(len(self.cache.verify()), 2)

    def test_raw_metadata_must_not_trigger_path_access(self):
        path = self.display / "display-sources.json"
        for bad in ({"../outside": "a" * 64}, {"osm/MC.osm.pbf": "bad"}, ["not a dictionary"]):
            path.write_text(json.dumps({"source_files": bad}), "utf8")
            with self.assertRaises(DataError):
                impact.report(self.cache, display=self.display)
