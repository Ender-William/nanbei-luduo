"""仅生成活动版本，发布后既有管理 API 也能独立安装。"""
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from luduo_manager.mapdata import packages, revisions
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store


def make_map(root: Path, version="v1", code="A"):
    path = root / code
    (path / "tiles/0/0").mkdir(parents=True, exist_ok=True)
    (path / "terrain/0/0").mkdir(parents=True, exist_ok=True)
    meta = dict(format="pseudos-vector", region_code=code, region_name="演示",
                package_version=version, style_profile="default", min_zoom=0, max_zoom=0,
                bbox=[-10, -10, 10, 10], vector_layers=["base", "hiking_routes"],
                terrain=dict(enabled=True, format="float32", min_zoom=0, max_zoom=0,
                             tile_path="/v1/packages/" + code + "/terrain/{z}/{x}/{y}.dem"))
    (path / "manifest.json").write_text(json.dumps(meta), "utf8")
    (path / "tiles/0/0/0.mvt").write_bytes(b"vector-" + version.encode())
    (path / "terrain/0/0/0.dem").write_bytes(bytes(36))
    (path / "search.json").write_text('{"places":[]}', "utf8")
    return path


class PublishTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.maps = self.root / "maps"
        self.cache = Store(self.root / "feed")
        self.anchor = make_map(self.maps)

    def test_only_current_files_are_exposed(self):
        current = make_map(self.root / "other", "v2")
        (current / ".env").write_bytes(b"secret")
        (current / "notes.txt").write_bytes(b"secret")
        (self.maps / "manager.sqlite").write_bytes(b"secret")
        (self.maps / ".revisions").mkdir()
        revisions.publish(current, self.anchor, "v2")
        removed = make_map(self.maps, "v3", "REMOVED")
        revisions.write_state(removed, {"deleted": True, "current": None})
        revision = publish(self.cache, self.maps)
        self.assertEqual(revision, publish(self.cache, self.maps))
        entry, = self.cache.verify()
        self.assertEqual((entry["version"], entry["path"]), ("v2", "maps/A.zip"))
        archive = self.cache.blob(entry)
        with zipfile.ZipFile(archive) as bundle:
            self.assertEqual(set(bundle.namelist()), {"manifest.json", "tiles/0/0/0.mvt",
                                                      "terrain/0/0/0.dem", "search.json"})
            self.assertEqual(bundle.read("tiles/0/0/0.mvt"), b"vector-v2")
        row = packages.import_zip(self.root / "install", archive, expected_region="A")
        self.assertEqual(row["package_version"], "v2")

    def test_broken_index_never_switches_the_publication(self):
        publish(self.cache, self.maps)
        first = self.cache.entries()
        (self.anchor / "search.json").write_text("{}", "utf8")
        with self.assertRaises(ValueError):
            publish(self.cache, self.maps)
        self.assertEqual(self.cache.verify(), first)

    def test_broken_pointer_does_not_remove_one_region_silently(self):
        make_map(self.maps, "v1", "B")
        revisions.write_state(self.anchor, {"current": "f" * 32})
        with self.assertRaises(ValueError):
            publish(self.cache, self.maps)
        self.assertFalse((self.cache.root / "index.json").exists())

    def test_mid_export_switch_is_detected(self):
        old = revisions.state
        previous = {"current": None}
        with patch.object(revisions, "state", side_effect=[previous, {"current": "f" * 32}]):
            with self.assertRaises(DataError):
                publish(self.cache, self.maps)
        self.assertEqual(old(self.anchor)["current"], None)
        self.assertFalse((self.cache.root / "index.json").exists())

    def test_same_map_version_cannot_change_its_contents(self):
        publish(self.cache, self.maps)
        before = self.cache.verify()
        (self.anchor / "tiles/0/0/0.mvt").write_bytes(b"new content")
        with self.assertRaises(DataError):
            publish(self.cache, self.maps)
        self.assertEqual(before, self.cache.verify())
