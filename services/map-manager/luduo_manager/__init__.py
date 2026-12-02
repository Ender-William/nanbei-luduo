"""Standalone authenticated map management API."""
import hmac
import os
from pathlib import Path
from types import SimpleNamespace

from flask import Flask, g, request
from sqlalchemy import URL, create_engine
from sqlalchemy.orm import sessionmaker

from .api.envelope import error
from .api.map_package_builds import vector_package_builds_bp
from .api.map_package_lifecycle import vector_package_lifecycle_bp
from .api.map_package_pulls import vector_package_pulls_bp
from .api.map_packages import MULTIPART_OVERHEAD_BYTES, vector_packages_bp
from .db import Base
from .mapdata.packages import MAX_ARCHIVE_BYTES
from .mapdata.osm_builder import restore_history


def create_app(state: Path, packages: Path, token: str) -> Flask:
    if not token.strip():
        raise ValueError("设置 MAP_ADMIN_TOKEN 后再启动更新服务")
    state = state.resolve()
    state.mkdir(parents=True, exist_ok=True)
    restore_history(state)
    app = Flask(__name__, instance_path=str(state))
    app.config.update(MAP_DATA_PACKAGE_ROOT=str(packages.resolve()),
                      MAP_DATA_URL=os.getenv("MAP_DATA_URL", "http://127.0.0.1:8081"),
                      MAP_BUILDER_ROOT=os.getenv("MAP_BUILDER_ROOT", "/opt/map-builder"),
                      MAX_CONTENT_LENGTH=MAX_ARCHIVE_BYTES + MULTIPART_OVERHEAD_BYTES)
    engine = create_engine(URL.create("sqlite", database=str(state / "manager.sqlite")))
    Base.metadata.create_all(engine)
    app.extensions["db_engine"] = engine
    app.extensions["db_session_factory"] = sessionmaker(engine, expire_on_commit=False)
    for blueprint in (vector_packages_bp, vector_package_pulls_bp,
                      vector_package_lifecycle_bp, vector_package_builds_bp):
        app.register_blueprint(blueprint, url_prefix="/manage")

    @app.before_request
    def authenticate():
        expected = ("Bearer " + token).encode()
        if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), expected):
            return error("AUTH_REQUIRED", "需要管理令牌", 401)
        g.current_user = SimpleNamespace(role="admin", username="map-admin")

    return app
