"""Windows 的目录联接与普通符号链接均不得让缓存跨目录读写。"""
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from luduo_sync.archive import regular
from luduo_sync.http import Remote, download
from luduo_sync.store import DataError, Store


class StorageLinksTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.area = self.root / "external"
        self.area.mkdir()
        self.cache = Store(self.root / "store")
        self.cache.root.mkdir()

    def link(self, path):
        if os.name == "nt":
            # Python 3.11 在 Windows 上无法通过 Path.is_symlink 判断目录联接。
            subprocess.run(["node", "-e", "require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                            str(self.area), str(path)], check=True)
        else:
            path.symlink_to(self.area, target_is_directory=True)

    def test_objects_may_not_point_out_of_store(self):
        objects = self.cache.root / "objects"
        self.link(objects)
        source = self.root / "data"
        source.write_bytes(b"content")
        with self.assertRaises(DataError):
            self.cache.put(source, "source/data", "source")
        self.assertEqual(list(self.area.iterdir()), [])

    def test_partial_transfer_does_not_follow_directory_or_reuse_external_bytes(self):
        partial = self.cache.root / ".partial"
        self.link(partial)
        with patch("luduo_sync.http._open", side_effect=AssertionError), self.assertRaises(DataError):
            download("https://example.org/file", partial / "part", Remote(100))
        self.assertEqual(list(self.area.iterdir()), [])

    def test_reader_rejects_reparse_attributes_without_python_312(self):
        info = SimpleNamespace(st_mode=stat.S_IFREG, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
        with patch.object(Path, "lstat", return_value=info), self.assertRaises(DataError):
            regular(self.area)
