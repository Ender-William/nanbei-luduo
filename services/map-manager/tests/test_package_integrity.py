"""避免本体与清单、检索或高程错版。"""
import hashlib
import json
import struct
import tempfile
import unittest
from pathlib import Path

from luduo_manager.mapdata.packages import VectorPackageError, validate_directory
from test_sync_publish import make_map


class PackageIntegrityTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = make_map(Path(root.name))
        self.file = self.path / "manifest.json"
        self.data = json.loads(self.file.read_bytes())
        self.terrain = self.path / "terrain/0/0/0.dem"
        self.tile = self.path / "tiles/0/0/0.mvt"
        self.data.update(tile_count=1, total_bytes=self.tile.stat().st_size, terrain_count=1,
                         terrain_bytes=36, tile_checksum=hashlib.sha256(self.tile.read_bytes()).hexdigest())
        self.write()

    def write(self, **overrides):
        self.file.write_text(json.dumps({**self.data, **overrides}), "utf8")

    def test_manifest_counters_bytes_and_content_hash(self):
        validate_directory(self.path)
        for key, value in [("tile_count", 0), ("tile_count", True), ("total_bytes", 9_000),
                           ("terrain_bytes", 99), ("terrain_count", 0), ("tile_checksum", "1" * 64)]:
            with self.subTest(key=key), self.assertRaises(VectorPackageError):
                self.write(**{key: value})
                validate_directory(self.path)

    def test_invalid_float32_or_wrong_terrain_owner(self):
        self.write(terrain={**self.data["terrain"], "tile_path": "/v1/packages/B/terrain/{z}/{x}/{y}.dem"})
        with self.assertRaises(VectorPackageError):
            validate_directory(self.path)
        self.write()
        self.terrain.write_bytes(struct.pack("<9f", float("nan"), *([0] * 8)))
        with self.assertRaises(VectorPackageError):
            validate_directory(self.path)
        self.terrain.write_bytes(bytes(35))
        self.write(terrain_bytes=35)
        with self.assertRaises(VectorPackageError):
            validate_directory(self.path)

    def test_json_index_must_agree_if_it_declares_a_revision(self):
        self.write(search_index_version="one")
        for key in ("package_version", "index_version", "region_code"):
            with self.subTest(key=key), self.assertRaises(VectorPackageError):
                (self.path / "search.json").write_text(json.dumps({key: "wrong", "places": []}), "utf8")
                validate_directory(self.path)

    def test_build_order_is_numeric_and_tms_y_descending(self):
        data = [self.tile.read_bytes()]
        for column, row in ((2, 10), (2, 9), (10, 1)):
            path = self.path / f"tiles/4/{column}/{row}.mvt"
            path.parent.mkdir(exist_ok=True, parents=True)
            data.append(f"{column}:{row}".encode())
            path.write_bytes(data[-1])
        joined = b"".join(data)
        self.write(max_zoom=4, tile_count=4, total_bytes=len(joined),
                   tile_checksum=hashlib.sha256(joined).hexdigest())
        validate_directory(self.path)
        self.tile.write_bytes(b"z" * len(data[0]))
        with self.assertRaisesRegex(VectorPackageError, "tile_checksum"):
            validate_directory(self.path)
