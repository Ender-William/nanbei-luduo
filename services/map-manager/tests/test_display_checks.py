"""显示资源应可独立校验，旧记录兼容，损坏时停止制作分发物。"""
import json
import unittest

import test_display_update as fixture
from luduo_manager.mapdata.display_update import prepare
from luduo_sync import impact, kit
from luduo_sync.store import DataError, digest


class DisplayChecksTest(unittest.TestCase):
    generate = fixture.DisplayUpdateTest.generate

    def setUp(self):
        fixture.DisplayUpdateTest.setUp(self)
        prepare(self.store, self.service, self.out, pin=self.generate())
        self.record = self.out / impact.DISPLAY_SOURCES
        self.inputs = json.loads(self.record.read_bytes())
        self.path = "assets/organic-roboto-medium.woff2"

    def check(self):
        return impact.report(self.store, display=self.out)["items"][0]

    def selected(self):
        return dict(kit._display_files(self.service.parents[1], self.out))

    def test_index_covers_every_output_and_no_untrusted_modules(self):
        row = self.check()
        self.assertEqual(row["state"], "current")
        self.assertEqual(len(row["outputs"]), 8)
        self.assertEqual({i["state"] for i in row["outputs"]}, {"current"})
        self.assertEqual(self.inputs["output_files"][self.path], digest(self.out / self.path))
        (self.out / "fonts.mjs").write_text("throw Error()", "utf8")
        self.assertEqual(self.selected()["services/map-data/fonts.mjs"], self.service / "fonts.mjs")

    def test_output_drift_is_reported_and_cannot_be_packaged(self):
        file = self.out / self.path
        file.write_bytes(b"wOF2damaged")
        for expected in ("corrupt", "missing"):
            row = self.check()
            self.assertEqual(row["state"], "rebuild")
            self.assertEqual([i["path"] for i in row["outputs"] if i["state"] == expected], [self.path])
            with self.assertRaises(DataError):
                self.selected()
            file.unlink(missing_ok=True)
        self.store.blob(self.store.entries()[0]).unlink()
        self.assertEqual(self.check()["state"], "blocked")

    def test_record_cannot_choose_arbitrary_locally_read_files(self):
        original = self.inputs.pop("output_files")
        self.record.write_text(json.dumps(self.inputs), "utf8")
        self.assertEqual(self.check()["outputs"], [])
        for table in (None, {}, {**original, "../private": "0" * 64}, {**original, self.path: 5}):
            self.inputs["output_files"] = table
            self.record.write_text(json.dumps(self.inputs), "utf8")
            with self.assertRaises(DataError):
                self.check()
            with self.assertRaises(DataError):
                self.selected()
