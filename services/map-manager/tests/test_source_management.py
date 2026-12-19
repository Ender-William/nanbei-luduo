"""管理端只触发受运维配置约束的同步。"""
import json
import os
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from luduo_manager import create_app
from test_sync_http import Origin

ROOT = "/manage/map/sources"
AUTH = {"Authorization": "Bearer demo-test"}


class SourceManagementTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.plan = self.path / "sources.toml"
        self.state = self.path / "state"
        self.cache = self.path / "cache"
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        self.server.seen = []
        self.server.body = b'{"v": 1}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.plan.write_text('[files]\n"catalog/demo.json" = '
                             f'"http://127.0.0.1:{self.server.server_port}/data"\n', "utf8")
        self.client = self.start()

    def start(self):
        with patch.dict(os.environ, {"MAP_SOURCE_PLAN": str(self.plan), "MAP_SOURCE_CACHE": str(self.cache)}):
            app = create_app(self.state, self.path / "maps", "demo-test")
        self.addCleanup(app.extensions["db_engine"].dispose)
        return app.test_client()

    def launch(self, action):
        result = self.client.post(ROOT + "/" + action, headers=AUTH)
        self.assertEqual(result.status_code, 202, result.text)
        return result.json["data"]["id"]

    def complete(self, job):
        for _ in range(100):
            result = self.client.get(ROOT + "/" + job, headers=AUTH)
            self.assertEqual(result.status_code, 200, result.text)
            record = result.json["data"]
            if record["status"] in ("completed", "failed"):
                return record
            time.sleep(0.02)
        self.fail("source sync timeout")

    def test_cannot_inject_a_download_or_read_without_authorization(self):
        self.assertEqual(self.client.get(ROOT).status_code, 401)
        self.assertEqual(self.client.post(ROOT + "/download").status_code, 401)
        response = self.client.post(ROOT + "/download", headers=AUTH, json={"url": "https://example.org"})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.server.seen, [])

    def test_check_download_verify_reuse_and_restart(self):
        result = self.complete(self.launch("check"))
        self.assertEqual(result["items"][0]["state"], "missing")
        item = self.complete(self.launch("download"))
        self.assertEqual(item["status"], "completed")
        self.assertRegex(item["sha256"], "^[a-f0-9]{64}$")
        self.assertTrue((self.cache / "index.json").is_file())
        self.assertTrue(all("Authorization" not in headers for _, _, headers in self.server.seen))
        self.assertNotIn(str(self.path), json.dumps(item))
        self.client = self.start()
        self.assertEqual(self.complete(item["id"])["sha256"], item["sha256"])
        self.assertEqual(self.complete(self.launch("check"))["items"][0]["state"], "current")
        requests = len(self.server.seen)
        self.assertEqual(self.complete(self.launch("verify"))["status"], "completed")
        self.assertEqual(requests, len(self.server.seen))

    def test_duplicate_work_not_queued_and_interrupted_job_recovered(self):
        started = threading.Event()
        release = threading.Event()

        def block(*args):
            started.set()
            release.wait(5)
            return []

        with patch("luduo_sync.sources.check", side_effect=block):
            job = self.launch("check")
            try:
                self.assertTrue(started.wait(2))
                self.assertEqual(self.client.post(ROOT + "/download", headers=AUTH).status_code, 409)
            finally:
                release.set()
            self.assertEqual(self.complete(job)["status"], "completed")
        path = self.state / "source-jobs" / (job + ".json")
        record = json.loads(path.read_bytes())
        record["status"] = "running"
        path.write_text(json.dumps(record), "utf8")
        self.client = self.start()
        self.assertEqual(self.complete(job)["status"], "failed")

    def test_build_impact_uses_only_the_local_cache_and_reports_untracked_maps(self):
        from_fixture = self.path / "maps" / "A"
        from_fixture.mkdir()
        (from_fixture / "manifest.json").write_text('{"package_version":"v1"}', "utf8")
        self.complete(self.launch("download"))
        count = len(self.server.seen)
        result = self.complete(self.launch("impact"))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["items"][0]["state"], "untracked")
        self.assertEqual(result["items"][0]["path"], "maps/A.zip")
        self.assertEqual(len(self.server.seen), count)
