"""离线管理队列不得触发在线解析，且应固定提交时的数据快照。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from luduo_manager.mapdata import osm_builder
from luduo_sync.rebuild import REFERENCE
from luduo_sync.store import Store


class BuildSourcesTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.builder = self.root / "builder"
        self.cache = Store(self.root / "cache")
        self.source = self.root / "part"
        self.source.write_bytes(b"test source")
        self.payload = {"region_code": "MC", "region_name": "Monaco", "offline": True, "max_zoom": 10}
        for name in ["node-test/bin/node", "jre/bin/java", "planetiler.jar",
                     "mapdata/tools/build-package.mjs", "mapdata/tools/derive-package.mjs"]:
            path = self.builder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"builder")
        env = patch.dict(os.environ, {"MAP_SOURCE_CACHE": str(self.cache.root)})
        env.start()
        self.addCleanup(env.stop)

    def test_offline_path_pins_immutable_inputs_at_queue_time(self):
        rows = [self.cache.put(self.source, path, "source") for path in ["osm/MC.osm.pbf", *REFERENCE.values()]]
        pin = self.cache.commit(rows)
        with patch.object(osm_builder, "_run_job") as enqueue, \
                patch.object(osm_builder, "resolve_osm_extract", side_effect=AssertionError("联网")):
            result = osm_builder.start_build(self.payload, self.root / "maps", self.builder)
        self.assertTrue(result["offline"])
        self.assertEqual(result["source_index_sha256"], pin)
        job = enqueue.call_args.args[0]
        paths = osm_builder._builder_paths(self.builder)
        with patch.object(osm_builder, "rebuild") as build:
            osm_builder._run_build(job, paths, self.root / "unused.pbf")
            self.assertEqual(build.call_args.kwargs["pin"], pin)
            self.assertEqual(build.call_args.args[1].code, "MC")

    def test_offline_mode_refuses_missing_sources_and_urls(self):
        with patch.object(osm_builder, "resolve_osm_extract", side_effect=AssertionError("联网")):
            with self.assertRaises(osm_builder.BuildError):
                osm_builder.start_build(self.payload, self.root / "maps", self.builder)
            with self.assertRaises(osm_builder.BuildError):
                osm_builder.start_build({**self.payload, "osm_url":
                                         "https://download.openstreetmap.fr/extracts/europe/monaco-latest.osm.pbf"},
                                        self.root / "maps", self.builder)

    def test_trusted_geofabrik_extraction_uses_anonymous_https(self):
        url = "https://download.geofabrik.de/europe/monaco-latest.osm.pbf"
        self.assertEqual(osm_builder._validate_url(url), url)
        for invalid in ["https://token@download.openstreetmap.fr/extracts/test.osm.pbf",
                        "https://download.geofabrik.de:8080/full.pbf", url + "?token=bad"]:
            with self.subTest(url=invalid), self.assertRaises(osm_builder.BuildError):
                osm_builder._validate_url(invalid)

    def test_local_recipe_and_operator_pin_match_the_cli(self):
        rows = [self.cache.put(self.source, path, "source") for path in
                ["osm/COAST.osm.pbf", "terrain/N43E007.hgt.gz", *REFERENCE.values()]]
        pin = self.cache.commit(rows)
        args = dict(self.payload, source_code="COAST", bounds="7.40,43.70,7.45,43.75",
                    compact_overviews=True, terrain_floor=0, terrain_attribution="demo",
                    source_index_sha256=pin)
        with patch.object(osm_builder, "_run_job") as enqueue:
            result = osm_builder.start_build(args, self.root / "maps", self.builder)
            recipe = osm_builder._local_build(enqueue.call_args.args[0], osm_builder._builder_paths(self.builder))
            self.assertEqual(result["source_index_sha256"], pin)
            self.assertEqual(recipe.source_code, "COAST")
            self.assertEqual(recipe.terrain_floor, 0)
            self.assertTrue(recipe.compact)
            with self.assertRaises(osm_builder.BuildError):
                osm_builder.start_build(dict(args, source_index_sha256="a" * 64), self.root / "maps", self.builder)
            self.assertEqual(enqueue.call_count, 1)

    def test_offline_options_cannot_be_silently_ignored(self):
        for change in (dict(max_zoom=True), dict(max_zoom=12.2), dict(terrain_floor=0),
                       dict(terrain_attribution="test"), dict(compact_overviews="no"),
                       dict(source_code="../coast"), dict(source_index_sha256="invalid"),
                       dict(bounds="7.4,43.7,7.40000001,43.8"),
                       dict(offline=False, compact_overviews=True)):
            with self.subTest(change=change), self.assertRaises(osm_builder.BuildError):
                osm_builder._validate_payload(dict(self.payload, **change))
