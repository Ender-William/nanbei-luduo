"""新版安装目录优先于旧安装，断裂的切换不能回退到不匹配的构建工具。"""
import tempfile
import unittest
from pathlib import Path

from luduo_manager.mapdata.osm_builder import BuildUnavailable, _builder_paths


class NativeLayoutTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.current = self.root / "luduo-current"
        self.touch(self.root, "node-legacy/bin/node", "jre/bin/java", "planetiler.jar",
                   "mapdata/tools/build-package.mjs")

    def touch(self, root, *names):
        for name in names:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()

    def test_legacy_and_current_share_only_scratch_directory(self):
        self.assertEqual(_builder_paths(self.root)["node"], self.root / "node-legacy/bin/node")
        self.touch(self.current, "node-local/bin/node", "jre/bin/java", "planetiler.jar",
                   "app/services/map-data/tools/build-package.mjs")
        paths = _builder_paths(self.root)
        self.assertEqual(paths["root"], self.root)
        self.assertEqual(paths["build_tool"].relative_to(self.current).as_posix(),
                         "app/services/map-data/tools/build-package.mjs")
        for name in ("node", "planetiler", "java_home"):
            self.assertTrue(paths[name].is_relative_to(self.current))

    def test_active_layout_does_not_fall_back_to_old_binaries(self):
        self.touch(self.current, "node-local/bin/node")
        with self.assertRaises(BuildUnavailable):
            _builder_paths(self.root)
