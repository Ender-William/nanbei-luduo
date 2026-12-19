"""暂停在传输、检查与索引切换边界，保证接收的取消不会覆盖已有安装。"""
import threading
import time
import unittest
from unittest.mock import patch

import test_source_management as fixtures
from luduo_sync import sources
from luduo_sync.store import Store

ROOT, AUTH = fixtures.ROOT, fixtures.AUTH


class CancellationTest(unittest.TestCase):
    setUp = fixtures.SourceManagementTest.setUp
    start = fixtures.SourceManagementTest.start
    launch = fixtures.SourceManagementTest.launch
    complete = fixtures.SourceManagementTest.complete

    def cancel(self, job, code=202):
        result = self.client.post(f"{ROOT}/{job}/cancel", headers=AUTH)
        self.assertEqual(result.status_code, code, result.text)
        return result.json.get("data")

    def stopped(self, job):
        for _ in range(150):
            row = self.client.get(f"{ROOT}/{job}", headers=AUTH).json["data"]
            if row["status"] == "canceled":
                return row
            time.sleep(.02)
        self.fail("not canceled")

    def test_cancel_while_receiving_preserves_prior_snapshot_and_resumes(self):
        first = self.complete(self.launch("download"))
        self.server.body = b'{"version": 2}'
        ready, release = threading.Event(), threading.Event()

        def pause(_url, part, expected, _checksum, *, progress):
            part.write_bytes(self.server.body[:3])
            progress(3, expected.size)
            ready.set()
            release.wait(5)
            progress(3, expected.size)
            self.fail("should not proceed")

        with patch("luduo_sync.sources.download", side_effect=pause):
            job = self.launch("download")
            try:
                self.assertTrue(ready.wait(3))
                url = f"{ROOT}/{job}/cancel"
                self.assertEqual(self.client.post(url).status_code, 401)
                self.assertEqual(self.client.post(url, headers=AUTH, json={"url": "x"}).status_code, 400)
                self.assertEqual(self.cancel(job)["current_bytes"], 3)
                self.assertTrue(self.cancel(job)["cancel_requested"])
            finally:
                release.set()
            self.assertEqual(self.stopped(job)["completed"], 0)
        self.assertEqual(self.complete(self.launch("verify"))["sha256"], first["sha256"])
        finished = self.complete(self.launch("download"))
        self.assertEqual(finished["completed"], 1)
        self.assertNotEqual(finished["sha256"], first["sha256"])
        self.assertIn("bytes=3-", [headers.get("Range") for _, _, headers in self.server.seen])
        self.cancel(job, 409)

    def test_accepted_cancel_during_probe_is_terminal(self):
        entered, release = threading.Event(), threading.Event()
        original = sources.probe

        def paused(url):
            entered.set()
            release.wait(5)
            return original(url)

        with patch("luduo_sync.sources.probe", side_effect=paused):
            job = self.launch("check")
            try:
                self.assertTrue(entered.wait(2))
                self.assertTrue(self.cancel(job)["cancel_requested"])
            finally:
                release.set()
            self.stopped(job)
        self.assertFalse((self.cache / "index.json").exists())
        self.cancel("0" * 32, 404)

    def test_cannot_claim_cancellation_after_commit_has_started(self):
        original = Store.commit
        entered, release = threading.Event(), threading.Event()

        def blocked(store, items):
            entered.set()
            release.wait(5)
            return original(store, items)

        with patch.object(Store, "commit", blocked):
            job = self.launch("download")
            try:
                self.assertTrue(entered.wait(2))
                self.cancel(job, 409)
            finally:
                release.set()
            self.assertEqual(self.complete(job)["status"], "completed")
