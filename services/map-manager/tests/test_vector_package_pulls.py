"""矢量区域包远程传输任务的服务层测试。"""

from __future__ import annotations

import errno
import json
import tempfile
import threading
import time
import unittest
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from luduo_manager.db import Base
from luduo_manager.mapdata.packages import import_zip, list_installed
from luduo_manager.mapdata import scheduler as pull_scheduler
from luduo_manager.mapdata.pulls import (
    PULL_DOWNLOADING,
    PULL_PAUSED,
    PULL_QUEUED,
    VectorPullError,
    bulk_control_pulls,
    create_pull_job,
    delete_pull,
    download_file,
    execute_pull,
    package_source_to_dict,
    pause_pull,
    pull_to_dict,
    recover_orphaned_jobs,
    resume_pull,
    retry_pull,
    save_package_source,
    select_startable_jobs,
)
from luduo_manager.models import AuditLog, VectorPackagePullJob

REGION = "PULL-TEST"
SOURCE_TEMPLATE = "https://maps.example.org/{region_code}/{version}.zip"


class VectorPackagePullServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(
            prefix="pseudos-vector-pull-"
        )
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        self.root.mkdir()
        database = Path(self.temporary.name) / "pulls.sqlite"
        engine = create_engine(
            f"sqlite:///{database}",
            connect_args={"check_same_thread": False},
        )
        Base.metadata.create_all(engine)
        self.sessions = sessionmaker(bind=engine)
        self.addCleanup(engine.dispose)

    def test_create_job_expands_region_and_redacts_query(self) -> None:
        with self.sessions() as session:
            source = save_package_source(session, {
                "enabled": True,
                "url_template": (
                    "https://maps.example.org/{region_code}.zip?token=secret"
                ),
                "default_version": "2026.10",
            })
            job = create_pull_job(
                session,
                region_code=REGION,
                region_name="传输测试区域",
                version="2026.10",
            )
            session.commit()
            result = pull_to_dict(job)

        self.assertTrue(source["enabled"])
        self.assertEqual(job.region_code, REGION)
        self.assertEqual(job.status, PULL_QUEUED)
        self.assertIn(f"{REGION}.zip?token=secret", job.source_url)
        self.assertEqual(
            result["source_url"],
            f"https://maps.example.org/{REGION}.zip?redacted",
        )
        self.assertNotIn("secret", str(result))
        self.assertTrue(package_source_to_dict(source)["enabled"])

    def test_source_is_disabled_by_default(self) -> None:
        with self.sessions() as session:
            with self.assertRaisesRegex(VectorPullError, "来源"):
                create_pull_job(
                    session,
                    region_code=REGION,
                    region_name="测试下载区域",
                )

    def test_create_job_persists_scheduled_at(self) -> None:
        scheduled = datetime(
            2026, 10, 21, 3, 0, tzinfo=timezone.utc,
        )
        with self.sessions() as session:
            self._enable_source(session)
            job = create_pull_job(
                session,
                region_code=REGION,
                region_name="预约区域",
                scheduled_at=scheduled.isoformat(),
            )
            session.commit()
            self.assertEqual(
                pull_to_dict(job)["scheduled_at"],
                scheduled.isoformat(),
            )

    def test_scheduled_job_waits_for_due_time_and_window(self) -> None:
        now = datetime(2026, 10, 20, 12, 0, tzinfo=timezone.utc)
        with self.sessions() as session:
            self._enable_source(session)
            job = create_pull_job(
                session,
                region_code=REGION,
                region_name="预约时段",
                scheduled_at=(now + timedelta(hours=1)).isoformat(),
            )
            session.commit()
            self.assertEqual(
                select_startable_jobs(
                    session,
                    running_ids=set(),
                    limit=10,
                    now=now,
                    policy=_window_policy("00:00", "23:59"),
                ),
                [],
            )
            self.assertEqual(
                select_startable_jobs(
                    session,
                    running_ids=set(),
                    limit=10,
                    now=now + timedelta(hours=2),
                    policy=_window_policy("02:00", "03:00"),
                ),
                [],
            )
            self.assertEqual(
                select_startable_jobs(
                    session,
                    running_ids=set(),
                    limit=10,
                    now=now + timedelta(hours=2),
                    policy=_window_policy("00:00", "23:59"),
                )[0].id,
                job.id,
            )

    def test_immediate_job_ignores_update_window(self) -> None:
        now = datetime(2026, 10, 20, 12, 0, tzinfo=timezone.utc)
        with self.sessions() as session:
            self._enable_source(session)
            job = create_pull_job(
                session,
                region_code=REGION,
                region_name="立即任务",
            )
            session.commit()
            rows = select_startable_jobs(
                session,
                running_ids=set(),
                limit=10,
                now=now,
                policy=_window_policy("02:00", "03:00"),
            )
            self.assertEqual(rows[0].id, job.id)

    def test_source_rejects_bad_templates_and_osm_tiles(self) -> None:
        with self.sessions() as session:
            with self.assertRaisesRegex(VectorPullError, "占位符"):
                save_package_source(session, {
                    "enabled": True,
                    "url_template": "https://maps.example.org/fixed.zip",
                })
            with self.assertRaisesRegex(VectorPullError, "HTTPS"):
                save_package_source(session, {
                    "enabled": True,
                    "url_template": "http://example.org/{region_code}.zip",
                })
            with self.assertRaisesRegex(VectorPullError, "OSM"):
                save_package_source(session, {
                    "enabled": True,
                    "url_template": (
                        "https://tile.openstreetmap.org/"
                        "{region_code}.zip"
                    ),
                })

    def test_enabling_source_requires_template(self) -> None:
        with self.sessions() as session:
            with self.assertRaisesRegex(VectorPullError, "模板"):
                save_package_source(session, {
                    "enabled": True,
                    "url_template": "",
                })

    def test_duplicate_active_region_is_rejected(self) -> None:
        with self.sessions() as session:
            self._job(session)
            with self.assertRaisesRegex(VectorPullError, "正在下载"):
                self._job(session)

    def test_pause_resume_and_retry_state_machine(self) -> None:
        with self.sessions() as session:
            job = self._job(session)
            self.assertEqual(
                pause_pull(session, job.id)["status"],
                PULL_PAUSED,
            )
            self.assertEqual(
                resume_pull(session, job.id)["status"],
                PULL_QUEUED,
            )
            job.status = "failed"
            job.error = "network down"
            result = retry_pull(session, job.id)
            self.assertEqual(result["status"], PULL_QUEUED)
            self.assertIsNone(job.error)

    def test_delete_removes_job_and_partial_file(self) -> None:
        with self.sessions() as session:
            job = self._job(session)
            partial = self.root / ".pulls" / f"{job.id}.zip.part"
            partial.parent.mkdir(parents=True)
            partial.write_bytes(b"partial")
            session.commit()

            result = delete_pull(session, job.id, root=self.root)

            self.assertEqual(result["status"], "deleted")
            self.assertIsNone(session.get(VectorPackagePullJob, job.id))
            self.assertFalse(partial.exists())

    def test_bulk_control_continues_after_one_error(self) -> None:
        with self.sessions() as session:
            job = self._job(session)
            result = bulk_control_pulls(
                session,
                [job.id, uuid.uuid4()],
                action="pause",
                root=self.root,
            )
            self.assertEqual(result["results"][0]["status"], PULL_PAUSED)
            self.assertEqual(len(result["errors"]), 1)

    def test_download_installs_package_and_writes_audit(self) -> None:
        archive = self._archive()
        with self.sessions() as session:
            job = self._job(session)
            job_id = job.id

        result = execute_pull(
            self.sessions,
            job_id,
            root=self.root,
            actor="admin",
            downloader=self._copy_downloader(archive),
        )

        self.assertEqual(result["status"], "applied")
        self.assertEqual(
            [row["region_code"] for row in list_installed(self.root)],
            [REGION],
        )
        with self.sessions() as session:
            audit = session.scalar(select(AuditLog).where(
                AuditLog.action == "map.vector_package.pull.applied"
            ))
            self.assertEqual(
                audit.action,
                "map.vector_package.pull.applied",
            )
            self.assertNotIn("example.org", audit.detail)

    def test_checksum_failure_keeps_existing_package(self) -> None:
        import_zip(self.root, self._archive(version="old"))
        with self.sessions() as session:
            job = self._job(
                session,
                expected_checksum="0" * 64,
            )
            job_id = job.id

        with self.assertLogs("pseudos.mapdata.pulls", level="WARNING"):
            with self.assertRaises(VectorPullError):
                execute_pull(
                    self.sessions,
                    job_id,
                    root=self.root,
                    actor="admin",
                    downloader=self._copy_downloader(
                        self._archive(version="new")
                    ),
                )

        self.assertEqual(
            list_installed(self.root)[0]["package_version"],
            "old",
        )
        with self.sessions() as session:
            job = session.get(VectorPackagePullJob, job_id)
            self.assertEqual(job.status, "failed")
            self.assertIn("SHA-256", job.error)

    def test_disk_full_marks_job_failed_with_clear_error(self) -> None:
        def downloader(_url, _target, _progress, _timeout, _status):
            raise OSError(errno.ENOSPC, "No space left on device")

        with self.sessions() as session:
            job = self._job(session)
            job_id = job.id

        with self.assertRaisesRegex(VectorPullError, "磁盘空间不足"):
            execute_pull(
                self.sessions,
                job_id,
                root=self.root,
                actor="admin",
                downloader=downloader,
            )
        with self.sessions() as session:
            job = session.get(VectorPackagePullJob, job_id)
            self.assertEqual(job.status, "failed")
            self.assertIn("磁盘空间不足", job.error)

    def test_download_pauses_without_advancing_and_resumes(self) -> None:
        payload = b"x" * (2 * 1024 * 1024)
        state = {"value": PULL_QUEUED}
        progress = []
        first_chunk = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                for offset in range(0, len(payload), 64 * 1024):
                    self.wfile.write(
                        payload[offset:offset + 64 * 1024]
                    )
                    self.wfile.flush()
                    time.sleep(0.01)

            def log_message(self, *_args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serving = threading.Thread(
            target=server.serve_forever,
            daemon=True,
        )
        serving.start()
        target = self.root / ".pulls" / "download.part"

        def on_progress(downloaded, _total):
            progress.append(downloaded)
            if downloaded:
                first_chunk.set()

        worker = threading.Thread(
            target=lambda: download_file(
                f"http://127.0.0.1:{server.server_port}/package.zip",
                target,
                on_progress,
                10,
                lambda: state["value"],
            ),
            daemon=True,
        )
        try:
            worker.start()
            self.assertTrue(first_chunk.wait(2))
            state["value"] = PULL_PAUSED
            paused_at = len(progress)
            time.sleep(0.12)
            self.assertEqual(len(progress), paused_at)
            state["value"] = PULL_QUEUED
            worker.join(timeout=5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(target.stat().st_size, len(payload))
        finally:
            server.shutdown()
            server.server_close()

    def test_existing_partial_uses_range_header(self) -> None:
        payload = b"abcdefghij" * 20_000
        received_range = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                range_header = self.headers.get("Range")
                received_range.append(range_header)
                start = int(range_header.split("=")[1].split("-")[0])
                body = payload[start:]
                self.send_response(206)
                self.send_header("Content-Length", str(len(body)))
                self.send_header(
                    "Content-Range",
                    f"bytes {start}-{len(payload) - 1}/{len(payload)}",
                )
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serving = threading.Thread(
            target=server.serve_forever,
            daemon=True,
        )
        serving.start()
        offset = 64 * 1024
        target = self.root / ".pulls" / "resume.part"
        target.parent.mkdir(parents=True)
        target.write_bytes(payload[:offset])
        try:
            download_file(
                f"http://127.0.0.1:{server.server_port}/package.zip",
                target,
                lambda _downloaded, _total: None,
                10,
                lambda: PULL_QUEUED,
            )
        finally:
            server.shutdown()
            server.server_close()

        self.assertEqual(received_range, [f"bytes={offset}-"])
        self.assertEqual(target.read_bytes(), payload)

    def test_delete_during_download_cancels_worker_and_removes_partial(
        self,
    ) -> None:
        payload = b"z" * (2 * 1024 * 1024)

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                for offset in range(0, len(payload), 64 * 1024):
                    self.wfile.write(
                        payload[offset:offset + 64 * 1024]
                    )
                    self.wfile.flush()
                    time.sleep(0.02)

            def log_message(self, *_args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with self.sessions() as session:
            self._enable_source(session)
            save_package_source(session, {
                "enabled": True,
                "url_template": (
                    f"http://127.0.0.1:{server.server_port}/"
                    "{region_code}.zip"
                ),
            })
            job = create_pull_job(
                session,
                region_code=REGION,
                region_name="删除运行任务",
            )
            session.commit()
            job_id = job.id
        result = {}

        def worker():
            result["value"] = execute_pull(
                self.sessions,
                job_id,
                root=self.root,
                actor="admin",
            )

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()
        deadline = time.monotonic() + 5
        try:
            while time.monotonic() < deadline:
                with self.sessions() as session:
                    current = session.get(VectorPackagePullJob, job_id)
                    if current and current.downloaded_bytes > 0:
                        delete_pull(session, job_id, root=self.root)
                        session.commit()
                        break
                time.sleep(0.05)
            thread.join(timeout=5)
        finally:
            server.shutdown()
            server.server_close()

        self.assertFalse(thread.is_alive())
        self.assertEqual(result["value"]["status"], "deleted")
        with self.sessions() as session:
            self.assertIsNone(session.get(VectorPackagePullJob, job_id))
        self.assertFalse(
            (self.root / ".pulls" / f"{job_id}.zip.part").exists()
        )

    def test_recover_orphaned_downloading_job_requeues_it(self) -> None:
        with self.sessions() as session:
            job = self._job(session)
            job.status = PULL_DOWNLOADING
            session.commit()
            changed = recover_orphaned_jobs(session, running_ids=set())
            self.assertEqual(changed, 1)
            self.assertEqual(job.status, PULL_QUEUED)

    def test_startable_jobs_skip_running_and_honor_limit(self) -> None:
        with self.sessions() as session:
            first = self._job(session)
            session.delete(first)
            session.flush()
            jobs = [
                create_pull_job(
                    session,
                    region_code=f"REGION-{index}",
                    region_name=f"区域 {index}",
                )
                for index in range(3)
            ]
            session.commit()
            selected = select_startable_jobs(
                session,
                running_ids={str(jobs[0].id)},
                limit=3,
            )

        self.assertEqual(
            [job.region_code for job in selected],
            ["REGION-1", "REGION-2"],
        )

    def test_scheduler_starts_pending_jobs_up_to_concurrency(self) -> None:
        with self.sessions() as session:
            self._enable_source(session)
            for index in range(3):
                create_pull_job(
                    session,
                    region_code=f"LIMIT-{index}",
                    region_name=f"并发区域 {index}",
                )
            session.commit()
        app = SimpleNamespace(
            config={
                "MAP_PACKAGE_PULL_CONCURRENCY": 2,
            },
            extensions={"db_session_factory": self.sessions},
        )
        started = []

        def runner(_app, job_id, _actor):
            started.append(job_id)

        with patch.object(pull_scheduler, "_running", set()):
            count = pull_scheduler.start_pending_pulls(
                app,
                runner=runner,
            )

        self.assertEqual(count, 2)
        self.assertEqual(len(started), 2)

    def _job(
        self,
        session,
        *,
        expected_checksum: str | None = None,
    ) -> VectorPackagePullJob:
        self._enable_source(session)
        job = create_pull_job(
            session,
            region_code=REGION,
            region_name="测试下载区域",
            expected_checksum=expected_checksum,
            actor="admin",
        )
        session.commit()
        return job

    def _enable_source(self, session) -> None:
        save_package_source(session, {
            "enabled": True,
            "url_template": SOURCE_TEMPLATE,
            "default_version": "2026.10",
        })

    def _archive(self, *, version: str = "2026.10") -> Path:
        target = Path(self.temporary.name) / f"{version}.zip"
        manifest = {
            "format": "mvt",
            "region_code": REGION,
            "region_name": "测试下载区域",
            "package_version": version,
            "style_profile": "default-light",
            "min_zoom": 0,
            "max_zoom": 0,
            "bbox": [-1, -1, 1, 1],
        }
        with zipfile.ZipFile(target, "w") as bundle:
            bundle.writestr("manifest.json", json.dumps(manifest))
            bundle.writestr("search.json", '{"places": []}')
            bundle.writestr("tiles/0/0/0.mvt", b"vector")
        return target

    def _copy_downloader(self, archive: Path):
        def download(url, target, progress, _timeout, _status):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read_bytes())
            progress(target.stat().st_size, target.stat().st_size)

        return download


def _window_policy(start: str, end: str) -> dict:
    return {
        "check_enabled": True,
        "check_interval_hours": 1,
        "window_start": start,
        "window_end": end,
        "window_timezone": "UTC",
        "last_run_at": None,
    }


if __name__ == "__main__":
    unittest.main()
