"""矢量区域包受控来源与持久化传输任务 API。"""

from __future__ import annotations

from threading import Lock

from flask import Blueprint, current_app, request

from luduo_manager.api.envelope import error, ok
from luduo_manager.api.errors import AUTH_1002, MAP_3301, MAP_3302, MAP_3303
from luduo_manager.api.map_admin import admin_actor
from luduo_manager.mapdata.pulls import (
    VectorPullError,
    bulk_control_pulls,
    create_pull_job,
    delete_pull,
    list_pull_jobs,
    load_package_source,
    package_source_to_dict,
    pause_pull,
    pull_to_dict,
    resume_pull,
    retry_pull,
    save_package_source,
)

# 同一实例的多条 HTTP 线程共享提交锁，覆盖查重到事务提交之间的时间窗。
_CONTROL_LOCK = Lock()

vector_package_pulls_bp = Blueprint("vector_package_pulls", __name__)


@vector_package_pulls_bp.get("/map/vector-package-source")
def package_source_endpoint():
    """读取受控矢量包下载来源。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _session() as session:
        return ok(package_source_to_dict(load_package_source(session)))


@vector_package_pulls_bp.put("/map/vector-package-source")
def save_package_source_endpoint():
    """保存受控来源模板；默认关闭，不触发网络请求。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    with _session() as session:
        try:
            value = save_package_source(session, payload)
            session.commit()
        except VectorPullError as exc:
            session.rollback()
            return error(*MAP_3301, details={"reason": str(exc)})
    return ok(package_source_to_dict(value))


@vector_package_pulls_bp.get("/map/vector-package-pulls")
def list_pulls_endpoint():
    """列出下载任务与进度。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _session() as session:
        return ok([pull_to_dict(row) for row in list_pull_jobs(session)])


@vector_package_pulls_bp.post("/map/vector-package-pulls")
def create_pull_endpoint():
    """创建一个排队下载任务；实际传输由 scheduler 执行。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    with _CONTROL_LOCK, _session() as session:
        try:
            job = create_pull_job(
                session,
                region_code=str(payload.get("region_code") or ""),
                region_name=str(payload.get("region_name") or ""),
                version=payload.get("version"),
                expected_checksum=payload.get("expected_checksum"),
                scheduled_at=payload.get("scheduled_at"),
                actor=actor,
            )
            result = pull_to_dict(job)
            session.commit()
        except VectorPullError as exc:
            session.rollback()
            return error(*MAP_3301, details={"reason": str(exc)})
    return ok(result, status=202)


@vector_package_pulls_bp.post(
    "/map/vector-package-pulls/<pull_id>/pause"
)
def pause_pull_endpoint(pull_id: str):
    """暂停下载任务。"""
    return _control_endpoint(pull_id, pause_pull)


@vector_package_pulls_bp.post(
    "/map/vector-package-pulls/<pull_id>/resume"
)
def resume_pull_endpoint(pull_id: str):
    """继续暂停任务。"""
    return _control_endpoint(pull_id, resume_pull)


@vector_package_pulls_bp.post(
    "/map/vector-package-pulls/<pull_id>/retry"
)
def retry_pull_endpoint(pull_id: str):
    """重试失败任务。"""
    return _control_endpoint(pull_id, retry_pull)


@vector_package_pulls_bp.delete("/map/vector-package-pulls/<pull_id>")
def delete_pull_endpoint(pull_id: str):
    """删除任务记录与未完成分片。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _CONTROL_LOCK, _session() as session:
        try:
            result = delete_pull(
                session,
                pull_id,
                root=_package_root(),
            )
            session.commit()
        except VectorPullError as exc:
            session.rollback()
            return _pull_error(exc)
    return ok(result)


@vector_package_pulls_bp.post("/map/vector-package-pulls/bulk")
def bulk_pull_endpoint():
    """对多个传输任务执行同一控制动作。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return error(*MAP_3301, details={"reason": "请求体必须是 JSON 对象"})
    ids = payload.get("ids")
    if not isinstance(ids, list) or not ids:
        return error(*MAP_3301, details={"reason": "ids 不能为空"})
    with _CONTROL_LOCK, _session() as session:
        try:
            result = bulk_control_pulls(
                session,
                ids,
                action=str(payload.get("action") or ""),
                root=_package_root(),
            )
            session.commit()
        except VectorPullError as exc:
            session.rollback()
            return error(*MAP_3301, details={"reason": str(exc)})
    return ok(result)


def _control_endpoint(pull_id: str, handler):
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _CONTROL_LOCK, _session() as session:
        try:
            result = handler(session, pull_id)
            session.commit()
        except VectorPullError as exc:
            session.rollback()
            return _pull_error(exc)
    return ok(result, status=202)


def _pull_error(exc: VectorPullError):
    if "不存在" in str(exc):
        return error(*MAP_3302, details={"reason": str(exc)})
    return error(*MAP_3303, details={"reason": str(exc)})


def _session():
    return current_app.extensions["db_session_factory"]()


def _package_root():
    return current_app.config["MAP_DATA_PACKAGE_ROOT"]
