"""数值高程栅格重采样的边界、字节序和发布失败场景。"""
import gzip
import math
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import build_dem  # noqa: E402


class GridTest(unittest.TestCase):
    def test_northwest_origin_and_bilinear_interpolation(self):
        tile = build_dem.HeightGrid(struct.pack(">9h", 10, 20, 30, 40, 50, 60, 70, 80, 90))
        self.assertEqual(tile.at(0, 0), 10)
        self.assertEqual(tile.at(1, 1), 90)
        self.assertEqual(tile.at(0.25, 0.25), 30)
        self.assertEqual(tile.at(0.25, 1), 75)

    def test_void_samples_are_ignored_and_never_become_fake_elevations(self):
        tile = build_dem.HeightGrid(struct.pack(">4h", 20, 40, -32768, 60))
        self.assertEqual(tile.at(0.5, 0.5), 40)
        with self.assertRaisesRegex(ValueError, "缺失"):
            tile.at(0, 1)
        for raw in [b"", b"\x00", bytes(6), bytes(10)]:
            with self.assertRaises(ValueError):
                build_dem.HeightGrid(raw)

    def test_canonical_file_names_cover_both_hemispheres(self):
        self.assertEqual(build_dem.cell_name(7, 43), "N43E007.hgt")
        self.assertEqual(build_dem.cell_name(-120, -6), "S06W120.hgt")

    def test_neighboring_xyz_tiles_share_exact_grid_samples(self):
        sample = lambda lon, lat: lon * 10 + lat
        a = build_dem.sample_tile(6, 32, 30, 17, sample)
        b = build_dem.sample_tile(6, 33, 30, 17, sample)
        c = build_dem.sample_tile(6, 32, 31, 17, sample)
        unpack = lambda buf: struct.unpack("<289f", buf)
        self.assertEqual(unpack(a)[16::17], unpack(b)[::17])
        self.assertEqual(unpack(a)[-17:], unpack(c)[:17])
        self.assertTrue(all(math.isfinite(value) for value in unpack(a)))

    def test_geographic_grid_converts_to_float32_and_refuses_overwrites(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            destination = root / "built"
            with gzip.open(root / "N43E007.hgt.gz", "wb") as stream:
                stream.write(struct.pack(">h", -17) * 1201**2)
            options = dict(bounds=(7.4, 43.72, 7.45, 43.78), min_zoom=11, max_zoom=11,
                           size=17, floor=0)
            outcome = build_dem.build(root, destination, **options)
            tiles = list(destination.rglob("*.dem"))
            self.assertEqual(outcome["tiles"], len(tiles))
            self.assertEqual(tiles[0].read_bytes(), bytes(17 * 17 * 4))
            with self.assertRaises(FileExistsError):
                build_dem.build(root, destination, **options)

    def test_invalid_source_and_unreasonable_requests_publish_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            destination = root / "built"
            for bounds, level in [((7, 43, 8, 44), 9), ((-180, -80, 180, 80), 22),
                                  ((7, 43, 8, 44), -1), ((7, 43, 7, 44), 13)]:
                with self.assertRaises((ValueError, FileNotFoundError)):
                    build_dem.build(root, destination, bounds, level, level, 17)
                self.assertFalse(destination.exists())
