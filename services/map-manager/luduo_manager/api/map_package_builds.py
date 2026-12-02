"""从 OSM 数据构建矢量区域包的后台任务 API（仅管理员）。"""

from __future__ import annotations

from pathlib import Path

from flask import Blueprint, current_app, request

from luduo_manager.api.envelope import error, ok
from luduo_manager.api.errors import AUTH_1002, MAP_3301, MAP_3307
from luduo_manager.api.map_admin import admin_actor
from luduo_manager.mapdata.osm_builder import (
    BuildError,
    cancel_batch,
    configure_workers,
    get_batch,
    get_job,
    job_to_dict,
    list_jobs,
    start_batch,
    start_build,
    worker_settings,
)

vector_package_builds_bp = Blueprint(
    "vector_package_builds", __name__
)


@vector_package_builds_bp.get("/map/vector-package-builds")
def list_builds_endpoint():
    """列出最近 20 个构建任务。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    return ok(list_jobs())


@vector_package_builds_bp.post("/map/vector-package-builds")
def create_build_endpoint():
    """从 OSM PBF 构建、校验并安装区域包（显式更新操作）。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    try:
        job = start_build(payload, _package_root(), _builder_root())
    except BuildError as exc:
        message = str(exc)
        code = MAP_3307 if "工具链" in message else MAP_3301
        return error(*code, details={"reason": message})
    return ok(job, status=202)


@vector_package_builds_bp.get("/map/vector-package-builds/batch")
def get_batch_endpoint():
    """读取一键批量构建任务状态。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    return ok(get_batch())


@vector_package_builds_bp.post("/map/vector-package-builds/batch")
def create_batch_endpoint():
    """按顺序构建全球/批量区域包；仅管理员。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    packages = payload.get("packages")
    if not isinstance(packages, list):
        return error(*MAP_3301, details={"reason": "packages 必须是数组"})
    try:
        batch = start_batch(packages, _package_root(), _builder_root())
    except BuildError as exc:
        message = str(exc)
        code = MAP_3307 if "工具链" in message else MAP_3301
        return error(*code, details={"reason": message})
    return ok(batch, status=202)


@vector_package_builds_bp.post("/map/vector-package-builds/batch/cancel")
def cancel_batch_endpoint():
    """请求停止一键批量构建（当前区域完成后停止）。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    return ok(cancel_batch())


@vector_package_builds_bp.get("/map/vector-package-builds/settings")
def build_settings_endpoint():
    """读取下载/转换并发 worker 配置。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    return ok(worker_settings())


@vector_package_builds_bp.put("/map/vector-package-builds/settings")
def update_build_settings_endpoint():
    """运行时调整下载/转换并发，持久化到构建器数据卷。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    try:
        updated = configure_workers(
            int(payload.get("download_workers", 0)),
            int(payload.get("convert_workers", 0)),
        )
    except (BuildError, TypeError, ValueError) as exc:
        return error(*MAP_3301, details={"reason": str(exc)})
    return ok(updated)


@vector_package_builds_bp.get("/map/vector-package-builds/<job_id>")
def build_status_endpoint(job_id: str):
    """读取单个构建任务阶段、进度与日志。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    job = get_job(job_id)
    if job is None:
        return error(*MAP_3301, details={"reason": "构建任务不存在"})
    return ok(job_to_dict(job))


def _package_root() -> Path:
    root = str(
        current_app.config.get("MAP_DATA_PACKAGE_ROOT") or "data/mapdata"
    )
    return Path(root).resolve()


def _builder_root() -> Path:
    root = str(
        current_app.config.get("MAP_BUILDER_ROOT") or "/opt/map-builder"
    )
    return Path(root).resolve()
