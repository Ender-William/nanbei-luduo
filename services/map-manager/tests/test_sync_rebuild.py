"""在运行制图工具前固定原料，并要求无在线回退。"""
import tempfile
import unittest
from pathlib import Path
import os
from unittest.mock import patch

from luduo_sync.rebuild import Build, rebuild
from luduo_sync.store import DataError, Store

REF = ["water-polygons-split-3857.zip", "natural_earth_vector.sqlite.zip", "lake_centerline.shp.zip"]


class LocalBuildTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = Store(self.root / "cache")
        self.jar = self.root / "planetiler.jar"
        self.jar.write_bytes(b"jar")
        self.output = self.root / "output" / "MC"
        self.service = self.root / "service"
        (self.service / "tools").mkdir(parents=True)
        for file in ("build-package.mjs", "derive-package.mjs", "build_dem.py", "extract_routes.py"):
            (self.service / "tools" / file).write_bytes(b"script")

    def prepare(self, names):
        entries = []
        for name in names:
            path = self.root / "source"
            path.write_bytes(name.encode())
            entries.append(self.cache.put(path, name, "source"))
        return self.cache.commit(entries)

    def build(self, **overrides):
        opts = dict(code="MC", name="摩纳哥", bounds="7.41,43.7,7.44,43.8", version="new",
                    out=self.output, planetiler=self.jar, service=self.service, max_zoom=12)
        return Build(**dict(opts, **overrides))

    def test_missing_or_corrupt_input_stops_before_any_process(self):
        self.prepare(["osm/MC.osm.pbf"])
        with patch("subprocess.run", side_effect=AssertionError("不应启动子进程")):
            with self.assertRaisesRegex(DataError, "water-polygons"):
                rebuild(self.cache, self.build())
            self.prepare(["osm/MC.osm.pbf"] + ["sources/" + name for name in REF])
            with self.assertRaisesRegex(DataError, "N43E007"):
                rebuild(self.cache, self.build(terrain_attribution="source"))
            self.cache.blob(self.cache.entries()[0]).write_bytes(b"bad")
            with self.assertRaisesRegex(DataError, "SHA-256"):
                rebuild(self.cache, self.build())

    def test_optional_coastal_floor_must_be_finite_and_requires_terrain(self):
        self.prepare(["osm/MC.osm.pbf", "terrain/N43E007.hgt.gz", *["sources/" + n for n in REF]])
        for floor, credit in [(float("nan"), "source"), (float("inf"), "source"), (0, "")]:
            with self.assertRaises(DataError):
                rebuild(self.cache, self.build(terrain_floor=floor, terrain_attribution=credit))
        calls = []

        def capture(command, **kwargs):
            if "build_dem.py" in command[1]:
                calls.extend(command)
                raise DataError("done")

        with patch("subprocess.run", side_effect=capture), self.assertRaisesRegex(DataError, "done"):
            rebuild(self.cache, self.build(terrain_floor=0, terrain_attribution="source"))
        self.assertEqual(calls[calls.index("--floor") + 1], "0")

    def test_big_intermediate_files_can_use_an_independent_local_scratch_volume(self):
        reference = ["sources/" + name for name in REF]
        self.prepare(["osm/MC.osm.pbf", *reference])
        scratch = self.root / "scratch"
        scratch.mkdir()

        def inspect(command, **kwargs):
            self.assertIn("--work", command)
            intermediate = Path(command[command.index("--work") + 1])
            self.assertEqual(intermediate.parent, scratch)
            self.assertTrue(intermediate.is_dir())
            raise DataError("stop")

        with patch.dict(os.environ, MAP_BUILD_SCRATCH=str(scratch)), patch("subprocess.run", side_effect=inspect):
            with self.assertRaisesRegex(DataError, "stop"):
                rebuild(self.cache, self.build())
        self.assertFalse(list(scratch.iterdir()))
        self.assertFalse(self.output.exists())

    def test_commands_use_local_inputs_and_request_routes_index_and_dem(self):
        rows = ["osm/MC.osm.pbf", "terrain/N43E007.hgt.gz"] + ["sources/" + name for name in REF]
        pin = self.prepare(rows)
        commands = []

        def run(command, **kwargs):
            line = list(map(str, command))
            commands.append(line)
            if "extract_routes.py" in line[1]:
                Path(line[line.index("--out") + 1]).write_bytes(b"route")
            if "derive-package.mjs" in line[1]:
                raise DataError("stop after planning")

        with patch("subprocess.run", side_effect=run), patch("socket.socket", side_effect=AssertionError):
            with self.assertRaisesRegex(DataError, "指定"):
                rebuild(self.cache, self.build(), pin="0" * 64)
            with self.assertRaisesRegex(DataError, "stop after planning"):
                rebuild(self.cache, self.build(terrain_attribution="credit"), pin=pin)
        base = next(c for c in commands if "build-package.mjs" in c[1])
        for option in ["--water-polygons", "--natural-earth", "--lake-centerlines", "--no-download"]:
            self.assertIn(option, base)
        self.assertNotIn("--no-addresses", base)
        self.assertTrue(any("build_dem.py" in c[1] for c in commands))
        self.assertIn("--routes", commands[-1])
        self.assertIn("--terrain-dir", commands[-1])
        self.assertFalse(self.output.exists())
