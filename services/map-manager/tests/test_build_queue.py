"""重复构建、批量排队、取消与损坏记录的回归测试。"""
import json
import tempfile
import threading
import unittest
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

from luduo_manager.mapdata import osm_builder as queue


def sample(code="MC", version="v1"):
    return queue.BuildJob(id="a" * 32, region_code=code, region_name="Monaco",
                          osm_url="", bounds="", max_zoom=14, version=version, offline=True)


class QueueTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for attr, value in {"_JOBS": {}, "_JOB_CONTEXT": {}, "_BATCH": None,
                            "_DOWNLOAD_QUEUE": [], "_CONVERT_QUEUE": [], "_HISTORY_FOLDER": None,
                            "_BATCH_CANCEL": False, "_CONVERT_WORKERS": 1}.items():
            patcher = patch.object(queue, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_duplicate_submission_returns_same_id_and_new_recipe_waits_for_its_region(self):
        args = {"region_code": "MC", "region_name": "Monaco", "version": "v1", "offline": True}
        with patch.object(queue, "_ensure_workers"), patch.object(queue, "_builder_paths"), \
                patch.object(queue, "_pin_sources"):
            first = queue.start_build(args, self.root, self.root)
            self.assertEqual(queue.start_build(args, self.root, self.root)["id"], first["id"])
            with self.assertRaises(queue.BuildError):
                queue.start_build(dict(args, version="v2"), self.root, self.root)
            self.assertEqual(queue._DOWNLOAD_QUEUE, [first["id"]])
            queue._JOBS[first["id"]].status = "failed"
            self.assertNotEqual(queue.start_build(args, self.root, self.root)["id"], first["id"])

    def test_invalid_batch_rows_are_rejected_before_worker_start_and_cancellation_limits_inflight(self):
        with patch("threading.Thread") as thread:
            with self.assertRaises(queue.BuildError):
                queue.start_batch([123], self.root, self.root)
            thread.assert_not_called()

    def test_cancel_before_next_submission_keeps_current_job(self):
        started = threading.Event()
        job = sample()
        queue._JOBS[job.id] = job

        def launch(*args):
            started.set()
            return {"id": job.id}
        queue._BATCH = {"status": "running", "completed": 0, "failed": 0, "errors": []}

        def tick(*args):
            queue.cancel_batch()
            job.status = "succeeded"

        with patch.object(queue, "start_build", side_effect=launch) as submit, \
                patch.object(queue.time, "sleep", side_effect=tick):
            queue._run_batch([{"region_code": "MC"}, {"region_code": "FR"}], self.root, self.root)
            self.assertTrue(started.is_set())
            self.assertEqual(submit.call_count, 1)
            self.assertEqual(queue.get_batch()["status"], "canceled")
            self.assertEqual(queue.get_batch()["completed"], 1)

    def test_unknown_record_fields_and_malformed_history_do_not_prevent_restoration(self):
        history = self.root / "build-history"
        history.mkdir()
        bad = history / ("b" * 32 + ".json")
        bad.write_text(json.dumps({"id": "b" * 32, "status": "failed"}), "utf8")
        good = sample()
        path = history / (good.id + ".json")
        path.write_text(json.dumps(dict(asdict(good), optional_future_flag=True)), "utf8")
        queue.restore_history(self.root)
        self.assertEqual(queue.get_job(good.id).status, "failed")
        self.assertIsNone(queue.get_job("b" * 32))
