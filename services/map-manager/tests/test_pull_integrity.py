"""已下载文件变更、重试和发布之间的控制信号都必须生效。"""
import shutil
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from unittest.mock import patch

from luduo_manager import create_app
from luduo_manager.mapdata import packages, pulls
from luduo_sync.publish import publish
from luduo_sync.store import Store
from test_sync_publish import make_map


class Mirror(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.headers.append(dict(self.headers))
        if self.path == "/move":
            self.send_response(302)
            self.send_header("Location", self.server.redirect)
            self.end_headers()
            return
        if self.headers.get("Range") and self.path == "/end":
            return self.send_error(416)
        data = b"replacement"
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("ETag", '"v2"')
        self.end_headers()
        self.wfile.write(data)


class PullIntegrityTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.maps = self.root / "maps"
        make_map(self.maps, "old")
        make_map(self.root / "new", "new")
        self.feed = Store(self.root / "feed")
        publish(self.feed, self.root / "new")
        entry = self.feed.entries()[0]
        self.archive = self.feed.blob(entry)
        app = create_app(self.root / "state", self.maps, "test")
        self.addCleanup(app.extensions["db_engine"].dispose)
        self.sessions = app.extensions["db_session_factory"]
        with self.sessions() as session:
            pulls.save_package_source(session, {"enabled": True, "url_template": "https://example.org/{region_code}.zip"})
            job = pulls.create_pull_job(session, region_code="A", region_name="Alpha", expected_checksum=entry["sha256"])
            session.commit()
            self.id = job.id
        self.target = self.maps / ".pulls" / f"{self.id}.zip.part"

    def copy(self, url, target, *args):
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(self.archive, target)

    def execute(self, copy=None):
        return pulls.execute_pull(self.sessions, self.id, root=self.maps, actor="test", downloader=copy or self.copy)

    def test_cancel_during_archive_validation_prevents_publication(self):
        validate = packages._extract_and_validate

        def cancel(*args):
            manifest = validate(*args)
            with self.sessions() as session:
                pulls.delete_pull(session, self.id, root=self.maps)
                session.commit()
            return manifest

        with patch.object(packages, "_extract_and_validate", side_effect=cancel):
            self.assertEqual(self.execute()["status"], "deleted")
        self.assertEqual(packages.list_installed(self.maps)[0]["package_version"], "old")
        self.assertFalse(self.target.exists())

    def test_pause_at_the_end_waits_even_if_the_transfer_is_already_complete(self):
        paused, finished = Event(), Event()
        results = []

        def pause(*args):
            self.copy(*args)
            with self.sessions() as session:
                pulls.pause_pull(session, self.id)
                session.commit()
            paused.set()

        def run():
            results.append(self.execute(pause))
            finished.set()

        worker = Thread(target=run, daemon=True)
        worker.start()
        try:
            self.assertTrue(paused.wait(4))
            self.assertFalse(finished.wait(0.3))
            self.assertEqual(packages.list_installed(self.maps)[0]["package_version"], "old")
        finally:
            with self.sessions() as session:
                if pulls._job_status(self.sessions, self.id) == "paused":
                    pulls.resume_pull(session, self.id)
                    session.commit()
            worker.join(5)
        self.assertEqual(results[0]["status"], "applied")

    def test_bad_hash_is_not_kept_as_a_resume_candidate(self):
        def wrong(*args):
            self.copy(*args)
            self.target.write_bytes(b"corrupt")

        with self.assertRaisesRegex(pulls.VectorPullError, "SHA-256"):
            self.execute(wrong)
        self.assertFalse(self.target.exists())
        with self.sessions() as session:
            pulls.retry_pull(session, self.id)
            session.commit()
        self.assertEqual(self.execute()["status"], "applied")

    def mirror(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Mirror)
        server.headers = []
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, f"http://127.0.0.1:{server.server_port}"

    def test_restart_if_a_completed_partial_receives_416(self):
        server, base = self.mirror()
        target = self.root / "old"
        target.write_bytes(b"stale")
        pulls.download_file(base + "/end", target, lambda *_: None, 3, lambda: "queued")
        self.assertEqual(target.read_bytes(), b"replacement")
        self.assertEqual(server.headers[0]["Range"], "bytes=5-")
        self.assertNotIn("Range", server.headers[1])
        self.assertFalse(any("Cookie" in row or "Authorization" in row for row in server.headers))

    def test_redirect_cannot_silently_change_the_configured_origin(self):
        source, base = self.mirror()
        other, url = self.mirror()
        source.redirect = url + "/destination"
        with self.assertRaises(pulls.VectorPullError):
            pulls.download_file(base + "/move", self.root / "file", lambda *_: None, 3, lambda: "queued")
        self.assertFalse(other.headers)

    def test_template_quotes_values_and_rejects_nonliteral_placeholders(self):
        url = pulls.expand_source_url("https://test.net/{region_name}/{version}", "MC", "法/国", "a?b#c")
        self.assertEqual(url, "https://test.net/%E6%B3%95%2F%E5%9B%BD/a%3Fb%23c")
        for template in ("https://test.net/{region_code}/{region_name.foo}", "https://test.net/{version:>10}/{region_code}"):
            with self.subTest(template=template), self.assertRaises(pulls.VectorPullError):
                pulls.expand_source_url(template, "MC", "name", "1")

    def test_retry_cannot_create_a_second_active_transfer_for_the_same_region(self):
        with self.sessions() as session:
            job = pulls._job_for_control(session, self.id)
            job.status = "failed"
            session.commit()
            pulls.create_pull_job(session, region_code="A", region_name="Alpha")
            session.commit()
            with self.assertRaisesRegex(pulls.VectorPullError, "已有"):
                pulls.retry_pull(session, self.id)

    def test_resume_validator_sent_and_full_response_replaces_stale_bytes(self):
        server, base = self.mirror()
        target = self.root / "old"
        target.write_bytes(b"stale")
        pulls._receipt(target).write_text('"v1"', "utf8")
        pulls.download_file(base + "/data", target, lambda *_: None, 3, lambda: "queued")
        self.assertEqual(server.headers[0]["If-Range"], '"v1"')
        self.assertEqual(target.read_bytes(), b"replacement")
        self.assertEqual(pulls._receipt(target).read_text("utf8"), '"v2"')
