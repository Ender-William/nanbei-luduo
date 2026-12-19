"""资料下载只使用预配置的地址，管理鉴权不传给上游。"""
import json

from flask import Blueprint, current_app, request

from luduo_sync.store import DataError
from luduo_manager.api.envelope import error, ok
from luduo_manager.api.errors import AUTH_1002
from luduo_manager.api.map_admin import admin_actor
from luduo_manager.mapdata.source_jobs import Busy

map_sources_bp = Blueprint("map_sources", __name__)
MAX_SELECT_BYTES = 64 * 1024
MAX_SELECT_PATHS = 256


@map_sources_bp.get("/map/sources/plan")
def paths():
    if admin_actor() is None:
        return error(*AUTH_1002)
    try:
        return ok({"paths": current_app.extensions["source_jobs"].paths()})
    except DataError as exc:
        return error("MAP_SOURCE_CONFIG", str(exc), 400)


def _select_field(fields):
    if len(fields) != 1 or fields[0][0] != "select":
        raise ValueError
    names = fields[0][1]
    if not isinstance(names, list) or not 1 <= len(names) <= MAX_SELECT_PATHS:
        raise ValueError
    if any(not isinstance(name, str) for name in names):
        raise ValueError
    return {"select": names}


def _read_subset(action):
    if request.args or (request.content_length or 0) > MAX_SELECT_BYTES:
        raise ValueError
    raw = request.stream.read(MAX_SELECT_BYTES + 1)
    if not raw:
        return None
    if action not in {"check", "download"} or not request.is_json or len(raw) > MAX_SELECT_BYTES:
        raise ValueError
    data = json.loads(raw.decode("utf8"), object_pairs_hook=_select_field)
    if not isinstance(data, dict):
        raise ValueError
    return data["select"]


@map_sources_bp.get("/map/sources")
@map_sources_bp.get("/map/sources/<job_id>")
def records(job_id=None):
    if admin_actor() is None:
        return error(*AUTH_1002)
    jobs = current_app.extensions["source_jobs"]
    if job_id is None:
        return ok(jobs.status())
    record = jobs.get(job_id)
    if not record:
        return error("MAP_SOURCE_NOT_FOUND", "未找到同步任务", 404)
    return ok(record)


@map_sources_bp.post("/map/sources/<action>")
def submit(action):
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    try:
        select = _read_subset(action)
    except (ValueError, RecursionError):
        return error("MAP_SOURCE_INPUT", "检查或下载只接受计划内的 select 路径列表，其他操作请使用空请求体", 400)
    try:
        result = current_app.extensions["source_jobs"].submit(action, actor, select=select)
        return ok(result, status=202)
    except Busy as exc:
        return error("MAP_SOURCE_BUSY", str(exc), 409)
    except DataError as exc:
        return error("MAP_SOURCE_CONFIG", str(exc), 400)


@map_sources_bp.post("/map/sources/<job_id>/cancel")
def cancel(job_id):
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    if request.args or request.stream.read(1):
        return error("MAP_SOURCE_INPUT", "取消原料任务无需传入参数", 400)
    try:
        row = current_app.extensions["source_jobs"].cancel(job_id, actor)
    except Busy as exc:
        return error("MAP_SOURCE_BUSY", str(exc), 409)
    if row is None:
        return error("MAP_SOURCE_NOT_FOUND", "未找到同步任务", 404)
    return ok(row, status=202)
