"""离线运行镜像启动前核对整包，工作目录里不写入未允许的文件。"""
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from luduo_sync.bundle import bundle
from luduo_sync.media import import_bundle, install
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store, digest
from test_sync_publish import make_map


class MediaTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.feed = Store(self.root / "cache")
        self.target = self.root / "deploy"
        make_map(self.root / "maps")
        publish(self.feed, self.root / "maps")
        record = bundle(self.feed)
        self.archive = Path(record["path"])
        self.checksum = record["sha256"]

    def test_no_network_no_extraction_of_tool_code_and_repeatable_installation(self):
        with patch("socket.socket", side_effect=AssertionError("禁止联网")):
            version = install(self.archive, self.checksum, self.target)
            self.assertTrue((version / "mapdata/A/manifest.json").is_file())
            self.assertFalse(list(self.target.rglob("README.txt")))
            self.assertEqual(version, install(self.archive, self.checksum, self.target))

    def test_import_updates_existing_cache_without_manual_extraction(self):
        cache = Store(self.target)
        with patch("socket.socket", side_effect=AssertionError("禁止联网")):
            pin = import_bundle(self.archive, self.checksum, cache)
            self.assertEqual(pin, digest(self.feed.root / "index.json"))
            item = cache.verify()[0]
            first = cache.blob(item)
            stamp = first.stat().st_mtime_ns
            self.assertEqual(import_bundle(self.archive, self.checksum, cache), pin)
            self.assertEqual(first.stat().st_mtime_ns, stamp)
            self.assertFalse((cache.root / "README.txt").exists())
            first.write_bytes(b"broken")
            self.assertEqual(import_bundle(self.archive, self.checksum, cache), pin)
            self.assertEqual(cache.verify(), self.feed.verify())

    def test_reject_malformed_replacement_and_preserve_previous_cache(self):
        cache = Store(self.target)
        import_bundle(self.archive, self.checksum, cache)
        before = cache.read_index()
        with zipfile.ZipFile(self.archive, "a") as archive:
            archive.writestr("extra", b"not in the index")
        with self.assertRaises(DataError):
            import_bundle(self.archive, digest(self.archive), cache)
        self.assertEqual(cache.read_index(), before)
        self.assertEqual(cache.verify(), self.feed.verify())

    def test_bad_pin_or_bad_payload_does_not_replace_existing_installation(self):
        for pin in ["", "wrong", "0" * 64]:
            with self.assertRaises(DataError):
                install(self.archive, pin, self.target)
        self.assertFalse(self.target.exists())
        with zipfile.ZipFile(self.archive, "a") as bundle_file:
            bundle_file.writestr("../../escape", b"x")
        with self.assertRaises(DataError):
            install(self.archive, digest(self.archive), self.target)
        self.assertFalse(list(self.root.rglob("escape")))
