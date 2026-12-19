"""离线字体与目录刷新写入独立目录，不改变内置基线。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from luduo_manager.mapdata.display_update import prepare
from luduo_sync.providers import GROUPS
from luduo_sync.store import DataError, Store


class DisplayUpdateTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = Store(self.root / "source")
        self.service = Path(__file__).resolve().parents[2] / "map-data"
        self.out = self.root / "display"

    def generate(self):
        rows = []
        for path, content in (("catalog/countries.json", {"id": "Countries", "v": 999999,
                               "g": [{"id": "World", "s": 101}]}),
                              ("catalog/countries_meta.txt", {"World": {"name": "World"}})):
            source = self.root / "data"
            source.write_text(json.dumps(content), "utf8")
            rows.append(self.store.put(source, path, "source", url=GROUPS["catalog"][path]))
        return self.store.commit(rows)

    def test_refresh_stable_code_and_keep_bundled_fonts(self):
        before = (self.service / "catalog/organic-maps-regions.json").read_bytes()
        pin = self.generate()
        with patch("socket.socket", side_effect=AssertionError):
            result = prepare(self.store, self.service, self.out, pin=pin)
        self.assertEqual(result["revision"], 999999)
        output = json.loads((self.out / "catalog/organic-maps-regions.json").read_bytes())
        self.assertEqual(output["entries"][0]["code"], "WORLD")
        self.assertEqual(before, (self.service / "catalog/organic-maps-regions.json").read_bytes())
        self.assertTrue((self.out / "assets/organic-roboto-medium.woff2").is_file())
        self.assertTrue((self.out / "assets/APACHE-2.0.txt").is_file())

    def test_missing_pair_or_wrong_fingerprint_preserves_output(self):
        self.generate()
        with self.assertRaises(DataError):
            prepare(self.store, self.service, self.out, pin="a" * 64)
        self.store.commit(self.store.entries()[:1])
        with self.assertRaises(DataError):
            prepare(self.store, self.service, self.out)
        self.assertFalse(self.out.exists())
