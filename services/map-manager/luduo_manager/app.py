"""Standalone authenticated map management API."""
import hmac
import os
import re
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from flask import Flask, g, jsonify, request
from sqlalchemy import URL, create_engine, text
from sqlalchemy.orm import sessionmaker

from .api.envelope import error
from .api.map_package_builds import vector_package_builds_bp
from .api.map_package_lifecycle import vector_package_lifecycle_bp
from .api.map_package_pulls import vector_package_pulls_bp
from .api.map_packages import MULTIPART_OVERHEAD_BYTES, vector_packages_bp
from .api.map_sources import map_sources_bp
from .db import Base
from .mapdata.packages import MAX_ARCHIVE_BYTES
from .mapdata.osm_builder import restore_history
from .mapdata.source_jobs import SourceJobs


_CORRELATION_ID_PATTERN = re.compile(r"[A-Za-z0-9._-]{1,128}\Z")


def create_app(state: Path, packages: Path, token: str) -> Flask:
    if not token.strip():
        raise ValueError("设置 MAP_ADMIN_TOKEN 后再启动更新服务")
    state = state.resolve()
    packages = packages.resolve()
    state.mkdir(parents=True, exist_ok=True)
    packages.mkdir(parents=True, exist_ok=True)
    restore_history(state)
    app = Flask(__name__, instance_path=str(state))
    app.config.update(MAP_DATA_PACKAGE_ROOT=str(packages.resolve()),
                      MAP_DATA_URL=os.getenv("MAP_DATA_URL", "http://127.0.0.1:8081"),
                      MAP_BUILDER_ROOT=os.getenv("MAP_BUILDER_ROOT", "/opt/map-builder"),
                      MAX_CONTENT_LENGTH=MAX_ARCHIVE_BYTES + MULTIPART_OVERHEAD_BYTES)
    engine = create_engine(URL.create("sqlite", database=str(state / "manager.sqlite")))
    Base.metadata.create_all(engine)
    app.extensions["db_engine"] = engine
    app.extensions["source_jobs"] = SourceJobs(
        state, os.getenv("MAP_SOURCE_PLAN"), Path(os.getenv("MAP_SOURCE_CACHE") or state / "sources"),
        maps=packages, display=Path(os.environ["MAP_DISPLAY_ROOT"]) if os.getenv("MAP_DISPLAY_ROOT") else None,
    )
    app.extensions["db_session_factory"] = sessionmaker(engine, expire_on_commit=False)
    for blueprint in (vector_packages_bp, vector_package_pulls_bp,
                      vector_package_lifecycle_bp, vector_package_builds_bp, map_sources_bp):
        app.register_blueprint(blueprint, url_prefix="/manage")

    @app.get("/healthz")
    def healthz():
        return jsonify({"service": "map-manager", "status": "ok"})

    @app.get("/readyz")
    def readyz():
        package_root = Path(app.config["MAP_DATA_PACKAGE_ROOT"])
        if not package_root.is_dir():
            return jsonify({
                "service": "map-manager",
                "status": "unavailable",
                "checks": {"package_root": "failed"},
            }), 503
        try:
            with engine.connect() as connection:
                connection.execute(text("SELECT 1"))
        except Exception:
            app.logger.exception("地图管理服务就绪检查失败")
            return jsonify({
                "service": "map-manager",
                "status": "unavailable",
                "checks": {"database": "failed"},
            }), 503
        return jsonify({
            "service": "map-manager",
            "status": "ready",
            "checks": {"database": "ok", "package_root": "ok"},
        })

    @app.before_request
    def authenticate():
        g.correlation_id = _safe_correlation_id(
            request.headers.get("X-Correlation-ID")
        )
        if request.path in {"/healthz", "/readyz"}:
            return None
        expected = ("Bearer " + token).encode()
        if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), expected):
            return error("AUTH_REQUIRED", "需要管理令牌", 401)
        g.current_user = SimpleNamespace(role="admin", username="map-admin")

    @app.after_request
    def add_correlation_header(response):
        response.headers["X-Correlation-ID"] = g.correlation_id
        return response

    return app


def _safe_correlation_id(value: str | None) -> str:
    if value and _CORRELATION_ID_PATTERN.fullmatch(value):
        return value
    return str(uuid4())
