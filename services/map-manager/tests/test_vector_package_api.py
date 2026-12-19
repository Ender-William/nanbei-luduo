"""矢量区域包管理 API 的权限、审计与运行时目录测试。"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace

from flask import Flask, g
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from luduo_manager.api.map_packages import vector_packages_bp
from luduo_manager.db import Base
from luduo_manager.mapdata.packages import import_zip, list_installed
from luduo_manager.models import AuditLog

REGION = "PACK-TEST"


class VectorPackageApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="pseudos-pack-api-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        self.root.mkdir()
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        self.sessions = sessionmaker(bind=engine)
        self.addCleanup(engine.dispose)
        self.app = Flask(__name__)
        self.app.config.update(MAP_DATA_PACKAGE_ROOT=str(self.root))
        self.app.extensions["db_session_factory"] = self.sessions
        self.app.register_blueprint(vector_packages_bp, url_prefix="/api/v1")

        @self.app.before_request
        def current_user():
            g.current_user = SimpleNamespace(
                username="admin",
                role="admin",
            )

        self.client = self.app.test_client()

    def test_upload_lists_package_and_writes_safe_audit(self) -> None:
        response = self.client.post(
            "/api/v1/map/vector-packages",
            data={
                "file": (io.BytesIO(self._archive()), "region.zip"),
                "region": REGION,
            },
            content_type="multipart/form-data",
        )

        self.assertEqual(response.status_code, 201)
        body = response.get_json()["data"]
        self.assertEqual(body["region_code"], REGION)
        self.assertNotIn("path", body)
        listed = self.client.get("/api/v1/map/vector-packages")
        self.assertEqual(
            [row["region_code"] for row in listed.get_json()["data"]],
            [REGION],
        )
        with self.sessions() as session:
            audit = session.scalar(select(AuditLog))
            self.assertEqual(audit.action, "map.package.import")
            self.assertNotIn(str(self.root), audit.detail)
            self.assertIn(REGION, audit.detail)

    def test_delete_moves_package_and_writes_audit(self) -> None:
        import_zip(self.root, self._archive_file())

        response = self.client.delete(
            f"/api/v1/map/vector-packages/{REGION}"
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(list_installed(self.root), [])
        self.assertEqual(
            len(list(self.root.glob(f".trash-{REGION}-*"))),
            1,
        )
        with self.sessions() as session:
            audit = session.scalar(select(AuditLog))
            self.assertEqual(audit.action, "map.package.delete")
            self.assertIn(REGION, audit.detail)

    def test_delete_audit_keeps_version_and_tile_count(self) -> None:
        import_zip(self.root, self._archive_file())

        response = self.client.delete(
            f"/api/v1/map/vector-packages/{REGION}"
        )

        self.assertEqual(response.status_code, 200)
        with self.sessions() as session:
            audit = session.scalar(select(AuditLog))
            detail = json.loads(audit.detail)
            self.assertEqual(detail["package_version"], "2026.10")
            self.assertEqual(detail["tile_count"], 1)

    def test_non_admin_cannot_manage_packages(self) -> None:
        @self.app.before_request
        def analyst():
            g.current_user = SimpleNamespace(
                username="analyst",
                role="analyst",
            )

        denied = self.client.get("/api/v1/map/vector-packages")

        self.assertEqual(denied.status_code, 403)
        self.assertEqual(
            denied.get_json()["error"]["code"],
            "AUTH_1002",
        )

    def test_missing_region_returns_not_found(self) -> None:
        response = self.client.delete(
            "/api/v1/map/vector-packages/DOES-NOT-EXIST"
        )

        self.assertEqual(response.status_code, 404)
        self.assertEqual(
            response.get_json()["error"]["code"],
            "MAP_3302",
        )

    def _archive(self) -> bytes:
        return self._archive_file().read_bytes()

    def _archive_file(self) -> Path:
        target = Path(self.temporary.name) / "region.zip"
        manifest = {
            "format": "mvt",
            "region_code": REGION,
            "region_name": "测试区域",
            "package_version": "2026.10",
            "style_profile": "default-light",
            "min_zoom": 0,
            "max_zoom": 0,
            "bbox": [-1, -1, 1, 1],
        }
        with zipfile.ZipFile(target, "w") as bundle:
            bundle.writestr("manifest.json", json.dumps(manifest))
            bundle.writestr("search.json", json.dumps({"places": []}))
            bundle.writestr("tiles/0/0/0.mvt", b"vector")
        return target
