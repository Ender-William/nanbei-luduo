"""便携包必须来自可信的发布套件和 SHA-256 固定的官方 Node。"""
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from luduo_sync.portable import windows
from luduo_sync.providers import Source
from luduo_sync.publish import publish
from luduo_sync.store import DataError, Store, digest
from test_sync_publish import make_map


class WindowsKitTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.kit = Store(self.root / "kit")
        self.node = Store(self.root / "node")
        self.out = self.root / "windows.zip"
        make_map(self.root / "maps")
        self.pin = publish(self.kit, self.root / "maps", resources=self.resources)
        runtime = self.root / "node.zip"
        with zipfile.ZipFile(runtime, "w") as f:
            f.writestr("node-v24.22.0-win-x64/node.exe", b"MZ test")
            f.writestr("node-v24.22.0-win-x64/LICENSE", b"Node license")
            f.writestr("node-v24.22.0-win-x64/extra.cmd", b"skip")
        self.plan = Source("node.zip", "https://nodejs.org/dist/v24.22.0/node-v24.22.0-win-x64.zip", digest(runtime))
        self.node.commit([self.node.put(runtime, self.plan.path, "source", url=self.plan.url)])

    def resources(self, cache):
        file = self.root / "example"
        with zipfile.ZipFile(file, "w") as f:
            for name in ("start.mjs", "LICENSE", "apps/demo/index.html", "services/map-data/server.mjs",
                         "apps/demo/node_modules/nanbei-luduo-map-sdk/dist/index.js"):
                f.writestr(name, b"example")
        yield cache.put(file, "runtime/reader.zip", "runtime")
        with zipfile.ZipFile(file, "w") as f:
            f.writestr("services/map-data/fonts.mjs", b"example")
        yield cache.put(file, "resources/display.zip", "resources")
        yield cache.put(file, "tool/luduo.pyz", "tool")
        yield cache.put(file, "sdk/nanbei-luduo-map-sdk-0.1.0.tgz", "sdk")

    def test_complete_deployment_with_local_entry_points_and_license(self):
        with patch("socket.socket", side_effect=AssertionError("联网")):
            result = windows(self.kit, self.pin, self.node, self.plan, self.out)
        self.assertEqual(result["sha256"], digest(self.out))
        with zipfile.ZipFile(self.out) as f:
            self.assertIn("luduo/mapdata/A/tiles/0/0/0.mvt", f.namelist())
            self.assertIn("luduo/node.exe", f.namelist())
            self.assertEqual(f.read("luduo/NODE-LICENSE.txt"), b"Node license")
            self.assertIn(self.pin, f.read("luduo/README.txt").decode("utf8"))
            self.assertIn(b"node.exe", f.read("luduo/start.cmd"))
            self.assertIn(b"--api-only", f.read("luduo/api.cmd"))
            self.assertFalse(any(name.endswith("/extra.cmd") for name in f.namelist()))
        other = self.root / "second.zip"
        windows(self.kit, self.pin, self.node, self.plan, other)
        self.assertEqual(digest(other), digest(self.out))

    def test_refuses_unknown_runtime_wrong_kit_and_existing_output(self):
        for bad in ("", "f" * 64):
            with self.assertRaises(DataError):
                windows(self.kit, bad, self.node, self.plan, self.out)
            with self.assertRaises(DataError):
                windows(self.kit, self.pin, self.node, Source("node.zip", self.plan.url, bad), self.out)
        self.assertFalse(self.out.exists())
        self.out.write_bytes(b"existing")
        with self.assertRaises((DataError, FileExistsError)):
            windows(self.kit, self.pin, self.node, self.plan, self.out)
        self.assertEqual(self.out.read_bytes(), b"existing")

    def test_no_silent_packaging_of_sources_or_bare_maps(self):
        other = Store(self.root / "minimal")
        pin = publish(other, self.root / "maps")
        with self.assertRaises(DataError):
            windows(other, pin, self.node, self.plan, self.out)
        self.assertFalse(self.out.exists())
