"""数据仓库协议的边界和失败恢复。"""
import hashlib
import json
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from luduo_sync.store import DataError, Store, decode_index, validate_path


class DataStoreTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = Store(self.root / "download")
        self.file = self.root / "sample"
        self.file.write_bytes(b"sample")
        self.entry = self.store.put(self.file, "maps/MC.zip", "map", version="v1")

    def test_verify_and_detect_corrupt_missing(self):
        self.store.commit([self.entry])
        self.assertEqual(self.store.entries(), [self.entry])
        self.assertEqual("current", self.store.status(self.entry))
        path = self.store.blob(self.entry)
        path.write_bytes(b"change")
        self.assertEqual("corrupt", self.store.status(self.entry))
        with self.assertRaises(DataError):
            self.store.verify()
        path.unlink()
        self.assertEqual("missing", self.store.status(self.entry))

    def test_index_switch_is_atomic_and_reproducible(self):
        other = self.store.put(self.file, "maps/FR.zip", "map")
        first = self.store.commit([self.entry, other])
        self.assertEqual(first, self.store.commit([other, self.entry]))
        self.assertEqual(first, hashlib.sha256((self.store.root / "index.json").read_bytes()).hexdigest())
        with self.assertRaises(DataError):
            self.store.commit([dict(other, sha256="1" * 64)])
        self.assertEqual(self.store.entries(), [other, self.entry])
        self.assertEqual(len(list((self.store.root / "objects").iterdir())), 1)

    def test_rejects_duplicate_or_ambiguous_names_and_bad_checksums(self):
        for path in ["../app", "/var/x", "maps\\MC.zip", "a:b", "a/./b", "a//b", "NUL.txt",
                     "maps/COM1", "a.", "foo ", "s%20", "a\n", "a/..", "e/x?y", "a/*", ""]:
            with self.subTest(path=path), self.assertRaises(DataError):
                validate_path(path)
        for broken in [dict(self.entry, bytes=True), dict(self.entry, sha256="12"*31),
                       dict(self.entry, path="maps/mc.zip"), dict(self.entry, path="maps"),
                       dict(self.entry, kind="unknown"), dict(self.entry, path="../bad")]:
            with self.subTest(broken=broken), self.assertRaises(DataError):
                self.store.commit([self.entry, broken])

    def test_rejects_incompatible_and_ambiguous_wire_data(self):
        for item in [b"{}", b"[]", b"not json", b'{"items":[],"items":[]}', b"\xff",
                     json.dumps({"format": "future", "items": [self.entry]}).encode()]:
            with self.subTest(item=item), self.assertRaises(DataError):
                decode_index(item)

    def test_object_store_disallows_aliases(self):
        self.store.commit([self.entry])
        obj = self.store.blob(self.entry)
        obj.unlink()
        try:
            obj.symlink_to(self.file)
        except OSError:
            with patch.object(Path, "is_symlink", lambda path: path == obj):
                with self.assertRaises(DataError):
                    self.store.blob(self.entry)
            return
        with self.assertRaises(DataError):
            self.store.verify()
