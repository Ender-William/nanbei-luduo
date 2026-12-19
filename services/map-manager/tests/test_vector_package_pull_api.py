"""矢量区域包来源与传输任务 API 契约测试。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from flask import Flask, g
from sqlalchemy import create_engine

from luduo_manager.api.map_package_pulls import vector_package_pulls_bp
from luduo_manager.db import Base
from luduo_manager.models import VectorPackagePullJob

REGION = "PULL-API"


class VectorPackagePullApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="pseudos-pull-api-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.addCleanup(engine.dispose)
        from sqlalchemy.orm import sessionmaker

        self.sessions = sessionmaker(bind=engine)
        self.app = Flask(__name__)
        self.app.config["MAP_DATA_PACKAGE_ROOT"] = str(self.root)
        self.app.extensions["db_session_factory"] = self.sessions
        self.app.register_blueprint(
            vector_package_pulls_bp,
            url_prefix="/api/v1",
        )

        @self.app.before_request
        def current_user():
            g.current_user = SimpleNamespace(
                username="admin",
                role="admin",
            )

        self.client = self.app.test_client()

    def test_source_create_list_and_control_job(self) -> None:
        saved = self.client.put(
            "/api/v1/map/vector-package-source",
            json={
                "enabled": True,
                "url_template": (
                    "https://maps.example.org/{region_code}.zip"
                ),
                "default_version": "2026.10",
            },
        )
        self.assertEqual(saved.status_code, 200)

        created = self.client.post(
            "/api/v1/map/vector-package-pulls",
            json={
                "region_code": REGION,
                "region_name": "API 下载区域",
            },
        )
        self.assertEqual(created.status_code, 202)
        job = created.get_json()["data"]
        self.assertEqual(job["status"], "queued")

        listed = self.client.get("/api/v1/map/vector-package-pulls")
        self.assertEqual(
            [row["region_code"] for row in listed.get_json()["data"]],
            [REGION],
        )
        paused = self.client.post(
            f"/api/v1/map/vector-package-pulls/{job['id']}/pause"
        )
        self.assertEqual(paused.get_json()["data"]["status"], "paused")
        bulk = self.client.post(
            "/api/v1/map/vector-package-pulls/bulk",
            json={"action": "resume", "ids": [job["id"]]},
        )
        self.assertEqual(
            bulk.get_json()["data"]["results"][0]["status"],
            "queued",
        )

    def test_non_admin_cannot_read_source(self) -> None:
        @self.app.before_request
        def analyst():
            g.current_user = SimpleNamespace(
                username="analyst",
                role="analyst",
            )

        response = self.client.get("/api/v1/map/vector-package-source")
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.get_json()["error"]["code"], "AUTH_1002")

    def test_create_scheduled_job_returns_schedule(self) -> None:
        self.client.put(
            "/api/v1/map/vector-package-source",
            json={
                "enabled": True,
                "url_template": (
                    "https://maps.example.org/{region_code}.zip"
                ),
            },
        )
        scheduled = "2026-10-21T03:00:00+00:00"
        response = self.client.post(
            "/api/v1/map/vector-package-pulls",
            json={
                "region_code": "PULL-API-S",
                "region_name": "预约 API 区域",
                "scheduled_at": scheduled,
            },
        )
        self.assertEqual(response.status_code, 202)
        self.assertEqual(
            response.get_json()["data"]["scheduled_at"],
            scheduled,
        )

    def test_missing_job_returns_404(self) -> None:
        response = self.client.post(
            "/api/v1/map/vector-package-pulls/"
            "00000000-0000-0000-0000-000000000000/pause"
        )
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.get_json()["error"]["code"], "MAP_3302")


if __name__ == "__main__":
    unittest.main()
