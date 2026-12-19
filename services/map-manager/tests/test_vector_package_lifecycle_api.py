"""矢量包更新策略、手动检查与回滚 API 契约。"""

from __future__ import annotations

import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace

from flask import Flask, g
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from luduo_manager.api.map_package_lifecycle import vector_package_lifecycle_bp
from luduo_manager.db import Base
from luduo_manager.mapdata.packages import import_zip
from luduo_manager.models import AuditLog

REGION = "LIFE-API"


class VectorPackageLifecycleApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(
            prefix="pseudos-vector-life-api-"
        )
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        self.root.mkdir()
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.addCleanup(engine.dispose)
        self.sessions = sessionmaker(bind=engine)
        self.app = Flask(__name__)
        self.app.config["MAP_DATA_PACKAGE_ROOT"] = str(self.root)
        self.app.extensions["db_session_factory"] = self.sessions
        self.app.extensions["vector_package_head_fetcher"] = (
            lambda _url: {
                "status": 200,
                "etag": '"v1"',
                "last_modified": None,
                "content_length": 100,
            }
        )
        self.app.register_blueprint(
            vector_package_lifecycle_bp,
            url_prefix="/api/v1",
        )

    def _as(self, role: str) -> None:
        @self.app.before_request
        def current_user():
            g.current_user = SimpleNamespace(username="alice", role=role)

    def test_policy_endpoints_require_admin(self) -> None:
        self._as("viewer")
        client = self.app.test_client()
        self.assertEqual(
            client.get("/api/v1/map/vector-package-update-policy").status_code,
            403,
        )
        self.assertEqual(
            client.put(
                "/api/v1/map/vector-package-update-policy",
                json={"check_enabled": True},
            ).status_code,
            403,
        )

    def test_admin_can_round_trip_policy(self) -> None:
        self._as("admin")
        client = self.app.test_client()
        saved = client.put(
            "/api/v1/map/vector-package-update-policy",
            json={
                "check_enabled": True,
                "check_interval_hours": 12,
                "window_start": "01:00",
                "window_end": "04:00",
                "window_timezone": "UTC",
            },
        )
        self.assertEqual(saved.status_code, 200)
        loaded = client.get("/api/v1/map/vector-package-update-policy")
        self.assertEqual(loaded.status_code, 200)
        body = loaded.get_json()["data"]
        self.assertTrue(body["check_enabled"])
        self.assertEqual(body["check_interval_hours"], 12)

    def test_manual_check_and_status_use_injected_head(self) -> None:
        self._as("admin")
        import_zip(self.root, self._archive("2026.10"))
        client = self.app.test_client()
        with self.sessions() as session:
            session.add(_source_setting())
            session.commit()
        checked = client.post(
            "/api/v1/map/vector-package-updates/check",
            json={},
        )
        self.assertEqual(checked.status_code, 200)
        self.assertEqual(checked.get_json()["data"]["checked"], 1)
        status = client.get("/api/v1/map/vector-package-updates")
        self.assertEqual(status.status_code, 200)
        row = status.get_json()["data"][0]
        self.assertEqual(row["region_code"], REGION)
        self.assertFalse(row["update_available"])
        self.assertFalse(row["has_backup"])

    def test_rollback_restores_previous_version_and_audits(self) -> None:
        self._as("admin")
        import_zip(self.root, self._archive("old"))
        import_zip(self.root, self._archive("new"))
        response = self.app.test_client().post(
            f"/api/v1/map/vector-package-rollback/{REGION}"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.get_json()["data"]["package_version"], "old",
        )
        with self.sessions() as session:
            audit = session.scalar(select(AuditLog).where(
                AuditLog.action == "map.vector_package.rollback"
            ))
            self.assertIsNotNone(audit)
            self.assertNotIn("example.org", audit.detail)

    def test_ignore_endpoint_clears_current_update_prompt(self) -> None:
        self._as("admin")
        import_zip(self.root, self._archive("2026.10"))
        state = {"etag": '"v1"'}
        self.app.extensions["vector_package_head_fetcher"] = (
            lambda _url: {
                "status": 200,
                "etag": state["etag"],
                "last_modified": None,
                "content_length": 100,
            }
        )
        client = self.app.test_client()
        with self.sessions() as session:
            session.add(_source_setting())
            session.commit()
        client.post("/api/v1/map/vector-package-updates/check", json={})
        state["etag"] = '"v2"'
        client.post("/api/v1/map/vector-package-updates/check", json={})
        status = client.get("/api/v1/map/vector-package-updates").get_json()
        self.assertTrue(status["data"][0]["update_available"])
        ignored = client.post(
            f"/api/v1/map/vector-package-updates/{REGION}/ignore"
        )
        self.assertEqual(ignored.status_code, 200)
        status = client.get("/api/v1/map/vector-package-updates").get_json()
        self.assertFalse(status["data"][0]["update_available"])

    def test_rollback_without_backup_returns_conflict(self) -> None:
        self._as("admin")
        import_zip(self.root, self._archive("only"))
        response = self.app.test_client().post(
            f"/api/v1/map/vector-package-rollback/{REGION}"
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json()["error"]["code"], "MAP_3312")

    def _archive(self, version: str) -> Path:
        target = Path(self.temporary.name) / f"{version}.zip"
        manifest = {
            "format": "mvt",
            "region_code": REGION,
            "region_name": "生命周期 API 测试",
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


def _source_setting():
    from luduo_manager.models import SystemSetting

    return SystemSetting(
        key="map.vector_package_source",
        value={
            "enabled": True,
            "url_template": "https://maps.example.org/{region_code}.zip",
            "default_version": "latest",
        },
    )


if __name__ == "__main__":
    unittest.main()
