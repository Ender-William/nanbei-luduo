"""仅用已有字体在临时目录构造来源变化，演练具有构建依赖的断网环境。"""
import json
import os
import subprocess
import sys
import unittest
from importlib.util import find_spec
from unittest.mock import patch

import test_display_update as fixture
from luduo_manager.mapdata.display_update import prepare
from luduo_sync import impact
from luduo_sync.providers import GROUPS
from luduo_sync.store import digest


@unittest.skipUnless(find_spec("fontTools") and find_spec("brotli"), "requires --group builder")
class FontConversionTest(unittest.TestCase):
    setUp = fixture.DisplayUpdateTest.setUp

    def test_warm_cache_converts_changed_font_to_reproducible_external_woff2(self):
        name = "fonts/07_roboto_medium.ttf"
        upstream = self.root / "upstream.ttf"
        asset = "assets/organic-roboto-medium.woff2"
        subprocess.run([sys.executable, "-m", "fontTools.ttLib.woff2", "decompress",
                        str(self.service / "assets/noto-sans-latin-600.woff2"),
                        "--output-file", str(upstream)], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        row = self.store.put(upstream, name, "source", url=GROUPS["fonts"][name])
        pin = self.store.commit([row])
        results = []
        for clock in ("1670000000", "1700000000"):
            out = self.root / clock
            with patch.dict(os.environ, {"SOURCE_DATE_EPOCH": clock}), patch("socket.socket", side_effect=AssertionError):
                result = prepare(self.store, self.service, out, pin=pin)
            self.assertEqual(result["fonts"], 1)
            self.assertEqual(impact.report(self.store, display=out)["items"][0]["state"], "current")
            record = json.loads((out / impact.DISPLAY_SOURCES).read_bytes())
            self.assertEqual(record["source_files"][name], row["sha256"])
            self.assertEqual(record["output_files"][asset], digest(out / asset))
            self.assertNotEqual(digest(self.service / asset), digest(out / asset))
            self.assertEqual((out / asset).read_bytes()[:4], b"wOF2")
            results.append(record)
        self.assertEqual(*results)
