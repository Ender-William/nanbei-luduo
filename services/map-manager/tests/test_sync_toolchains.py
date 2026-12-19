"""发布清单本身必须完整锁定可执行工具，Linux/Windows 可分别准备。"""
import tomllib
import unittest
from pathlib import Path

from luduo_sync.providers import parse_plan

PLANS = Path(__file__).resolve().parents[3] / "tools/offline"


def read(name):
    results = parse_plan(tomllib.loads((PLANS / name).read_text(encoding="utf8")))
    return {source.path: source for source in results}


class ToolchainsTest(unittest.TestCase):
    def test_linux_and_windows_native_runtimes_are_independently_pinned(self):
        linux = read("linux-x64.toml")
        self.assertEqual(set(linux), {"node.tar.xz", "jre.tar.gz", "planetiler.jar"})
        self.assertEqual(linux["planetiler.jar"], read("builder.toml")["planetiler.jar"])
        windows = read("windows-x64.toml")
        self.assertEqual(set(windows), {"node.zip"})
        self.assertEqual(linux["node.tar.xz"].url.split("/")[4], windows["node.zip"].url.split("/")[4])
        for item in [*linux.values(), *windows.values()]:
            self.assertRegex(item.sha256, r"^[a-f0-9]{64}$")
            self.assertTrue(item.url.startswith("https://"))

    def test_catalog_bootstrap_contains_no_map_or_font_payload(self):
        data = read("catalog.toml")
        self.assertIn("catalog/geofabrik.json", data)
        self.assertTrue(all(name.startswith("catalog/") for name in data))
