"""Queued builds must remain observable after an independent manager restarts."""
import json
import tempfile
import unittest
from dataclasses import asdict
from pathlib import Path

from luduo_manager import create_app
from luduo_manager.mapdata.osm_builder import BuildJob


class BuildHistoryTests(unittest.TestCase):
    def test_restart_reports_interrupted_build_by_original_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            job = BuildJob(id="a" * 32, region_code="AA", region_name="Area",
                           osm_url="", bounds="", max_zoom=8, version="A")
            folder = state / "build-history"
            folder.mkdir()
            (folder / (job.id + ".json")).write_text(json.dumps(asdict(job)), encoding="utf-8")
            app = create_app(state, state / "packages", "test-admin")
            with app.test_client() as client:
                res = client.get("/manage/map/vector-package-builds/" + job.id,
                                 headers={"Authorization": "Bearer test-admin"})
            app.extensions["db_engine"].dispose()
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.json["data"]["status"], "failed")
            self.assertIn("中断", res.json["data"]["stage"])
