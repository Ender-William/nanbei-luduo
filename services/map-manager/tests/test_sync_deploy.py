"""整套版本的离线安装、损坏检测与回退。"""
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from luduo_sync.deploy import active, deploy, rollback
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store
from test_sync_publish import make_map


class DeployTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.maps = self.root / "maps"
        self.target = self.root / "deployment"
        self.cache = Store(self.root / "feed")
        self.publish("one")

    def publish(self, version):
        make_map(self.maps, version)
        make_map(self.maps, version, "SECOND")
        return publish(self.cache, self.maps)

    def test_offline_repeat_install_and_rollback(self):
        with patch("socket.socket", side_effect=AssertionError("不允许联网")):
            first = deploy(self.cache, self.target)
            self.assertEqual(active(self.target), first)
            self.assertEqual(deploy(self.cache, self.target), first)
            with self.assertRaises(DataError):
                rollback(self.target)
            self.publish("two")
            second = deploy(self.cache, self.target)
            self.assertNotEqual(first, second)
            self.assertEqual(active(self.target), second)
            self.assertEqual((second / "mapdata/SECOND/tiles/0/0/0.mvt").read_bytes(), b"vector-two")
            self.assertEqual(rollback(self.target), first)
            self.assertEqual(active(self.target), first)
            self.assertEqual(rollback(self.target), second)
            self.assertTrue((first / "mapdata/A/terrain/0/0/0.dem").is_file())

    def test_integrity_check_and_failed_install_preserve_all_old_regions(self):
        first = deploy(self.cache, self.target)
        self.publish("two")
        self.cache.blob(self.cache.entries()[-1]).write_bytes(b"bad")
        with self.assertRaises(DataError):
            deploy(self.cache, self.target)
        self.assertEqual(active(self.target), first)
        self.assertEqual((first / "mapdata/A/tiles/0/0/0.mvt").read_bytes(), b"vector-one")

    def test_malformed_but_correctly_hashed_package_is_refused(self):
        first = deploy(self.cache, self.target)
        self.publish("two")
        path = self.root / "bad.zip"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("../escape", b"bad")
        bad = self.cache.put(path, "maps/SECOND.zip", "map", region="SECOND", version="two")
        self.cache.commit([self.cache.entries()[0], bad])
        with self.assertRaises(ValueError):
            deploy(self.cache, self.target)
        self.assertEqual(active(self.target), first)
        self.assertFalse(list(self.target.rglob("escape")))

    def test_rollback_checks_files_and_never_selects_broken_revision(self):
        first = deploy(self.cache, self.target)
        self.publish("two")
        second = deploy(self.cache, self.target)
        (first / "mapdata/A/search.json").write_text("{}", encoding="utf8")
        with self.assertRaises(DataError):
            rollback(self.target)
        self.assertEqual(active(self.target), second)

    def test_fingerprint_and_source_extraction(self):
        with self.assertRaises(DataError):
            deploy(self.cache, self.target, pin="0" * 64)
        inputs = Store(self.root / "inputs")
        entry = inputs.put(self.maps / "A/search.json", "osm/X.osm.pbf", "source")
        pin = inputs.commit([entry])
        path = deploy(inputs, self.root / "offline", pin=pin)
        self.assertEqual((path / "raw/osm/X.osm.pbf").read_bytes(), inputs.blob(entry).read_bytes())

    def test_private_and_misplaced_runtime_files_are_refused(self):
        first = deploy(self.cache, self.target)
        runtime = ("runtime/reader.zip", "runtime")
        assets = ("resources/display.zip", "resources")
        for (path, kind), name in [
            (runtime, "start.mjs.copy"), (runtime, "LICENSE/private"),
            (runtime, "apps/demo/temp.js"), (runtime, "services/map-data/local-debug.mjs"),
            (runtime, "services/map-data/fonts.mjs"), (assets, "services/map-data/server.mjs"),
            (assets, "services/map-data/assets/private.txt"),
        ]:
            archive = self.root / "unexpected.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr(name, b"unexpected")
            entry = self.cache.put(archive, path, kind)
            self.cache.commit([*self.cache.entries()[:2], entry])
            with self.subTest(name=name), self.assertRaises(DataError):
                deploy(self.cache, self.target)
            self.assertEqual(active(self.target), first)

    def test_runtime_archives_reject_traversal_and_cross_file_overwrites(self):
        first = deploy(self.cache, self.target)
        for name in ("../escape", "mapdata/A/search.json", "services/other/.env", "C:/x"):
            path = self.root / "bad-runtime.zip"
            with zipfile.ZipFile(path, "w") as z:
                z.writestr(name, b"bad")
            bad = self.cache.put(path, "runtime/reader.zip", "runtime")
            self.cache.commit([*self.cache.entries()[:2], bad])
            with self.subTest(path=name), self.assertRaises(DataError):
                deploy(self.cache, self.target)
            self.assertEqual(active(self.target), first)
