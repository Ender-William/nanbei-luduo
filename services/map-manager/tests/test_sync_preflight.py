"""从移动介质离线检查新版本，预检阶段不落盘也不执行附带代码。"""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from luduo_sync import deploy, media
from luduo_sync.bundle import bundle, find_bundle
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store
from test_sync_publish import make_map


class PreflightTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = Store(self.root / "local")
        self.feed = Store(self.root / "feed")
        self.target = self.root / "offline"
        make_map(self.root / "maps")
        self.pin = publish(self.feed, self.root / "maps")
        output = bundle(self.feed)
        self.zip = Path(output["path"])
        self.checksum = output["sha256"]

    def test_preflight_and_deployment_are_separate_and_read_only(self):
        with patch("socket.socket", side_effect=AssertionError):
            initial = media.check_bundle(self.zip, self.checksum, self.cache)
            self.assertEqual(initial["items"][0]["state"], "missing")
            self.assertEqual(initial["sha256"], self.pin)
            self.assertGreater(initial["bytes_to_fetch"], 0)
            self.assertFalse(self.cache.root.exists())
            self.assertEqual(deploy.status(self.target, self.pin), {"state": "missing"})
            self.assertFalse(self.target.exists())
            media.import_bundle(self.zip, self.checksum, self.cache)
            after = media.check_bundle(self.zip, self.checksum, self.cache)
            self.assertEqual(after["items"][0]["state"], "current")
            self.assertEqual(after["bytes_to_fetch"], 0)
            active = deploy.deploy(self.cache, self.target)
            self.assertEqual(deploy.status(self.target, self.pin)["state"], "current")
            self.assertEqual(deploy.status(self.target, "e" * 64)["state"], "update")
            (active / "mapdata/A/search.json").write_bytes(b"bad")
            self.assertEqual(deploy.status(self.target, self.pin)["state"], "corrupt")

    def test_wrong_checksum_or_unique_object_size(self):
        with self.assertRaises(DataError):
            media.check_bundle(self.zip, "0" * 64, self.cache)
        row = self.feed.entries()[0]
        self.feed.commit([row, dict(row, path="copy/data", kind="source")])
        output = bundle(self.feed)
        info = media.check_bundle(Path(output["path"]), output["sha256"], self.cache)
        self.assertEqual(info["bytes_to_fetch"], row["bytes"])
        self.assertFalse(self.cache.root.exists())

    def test_download_name_includes_content_and_short_fingerprint(self):
        def name():
            file, info = find_bundle(self.feed, self.feed.read_index())
            file.close()
            return info["path"]
        self.assertEqual(name(), f"nanbei-luduo-maps-{self.pin[:12]}.zip")
        row = self.feed.entries()[0]
        rev = self.feed.commit([dict(row, path="osm/demo.pbf", kind="source")])
        bundle(self.feed)
        self.assertEqual(name(), f"nanbei-luduo-sources-{rev[:12]}.zip")

    def test_upgrading_from_a_damaged_install_keeps_the_last_good_rollback(self):
        first = deploy.deploy(self.feed, self.target)
        make_map(self.root / "maps", "v2")
        publish(self.feed, self.root / "maps")
        broken = deploy.deploy(self.feed, self.target)
        (broken / "mapdata/A/search.json").write_bytes(b"broken")
        make_map(self.root / "maps", "v3")
        publish(self.feed, self.root / "maps")
        deploy.deploy(self.feed, self.target)
        self.assertEqual(deploy.rollback(self.target), first)
