"""现有安装任务与新的匿名发布协议互通。"""
import tempfile
import unittest
from pathlib import Path
from threading import Thread

from luduo_manager import create_app
from luduo_manager.mapdata.lifecycle import check_region_update, ignore_update, list_update_status
from luduo_manager.mapdata.pulls import (VectorPullError, create_pull_job, download_file, execute_pull,
                                         save_package_source)
from luduo_sync.feed import serve
from luduo_sync.publish import publish
from luduo_sync.store import Store
from test_sync_publish import make_map


class FeedManagementTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.maps = self.root / "maps"
        self.remote_maps = self.root / "remote"
        self.feed = Store(self.root / "feed")
        make_map(self.maps, "one")
        make_map(self.remote_maps, "two")
        publish(self.feed, self.remote_maps)
        server = serve(self.feed, 0)
        self.base = f"http://127.0.0.1:{server.server_port}/files/maps/"
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        app = create_app(self.root / "state", self.maps, "admin")
        self.sessions = app.extensions["db_session_factory"]
        self.addCleanup(app.extensions["db_engine"].dispose)
        with self.sessions() as session:
            save_package_source(session, {"enabled": True, "url_template": self.base + "{region_code}.zip"})
            session.commit()

    def test_first_check_compares_installed_and_ignoring_only_applies_to_one_revision(self):
        with self.sessions() as session:
            check = lambda: check_region_update(session, self.maps, "A")
            first = check()
            self.assertTrue(first["update_available"])
            self.assertEqual(first["remote_version"], "two")
            self.assertEqual(first["sha256"], self.feed.entries()[0]["sha256"])
            self.assertTrue(check()["update_available"])
            ignore_update(session, self.maps, "A")
            self.assertFalse(check()["update_available"])
            self.assertFalse(check()["update_available"])
            make_map(self.remote_maps, "three")
            publish(self.feed, self.remote_maps)
            self.assertTrue(check()["update_available"])
            job = create_pull_job(session, region_code="A", region_name="演示")
            session.commit()
            job_id = job.id
        execute_pull(self.sessions, job_id, root=self.maps, actor="admin")
        with self.sessions() as session:
            self.assertFalse(list_update_status(session, self.maps)[0]["update_available"])
            self.assertFalse(check_region_update(session, self.maps, "A")["update_available"])

    def test_advertised_hash_checked_even_without_manual_checksum(self):
        path = self.feed.blob(self.feed.entries()[0])
        path.write_bytes(bytes(path.stat().st_size))
        with self.assertRaisesRegex(VectorPullError, "SHA-256"):
            download_file(self.base + "A.zip", self.root / "download.part",
                          lambda *_: None, 10, lambda: "queued")
