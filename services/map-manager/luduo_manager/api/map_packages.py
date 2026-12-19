"""浏览器矢量区域包的导入、列表与可恢复删除端点。

地图包只落在部署环境的 ``MAP_DATA_PACKAGE_ROOT``，不进入版本库。
管理操作仅限管理员；审计只记录区域、版本、瓦片数与结果，不记录
上传文件名、文件系统绝对路径或用户坐标。
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path

from flask import Blueprint, current_app, request
from sqlalchemy.orm import Session

from luduo_manager.api.envelope import error, ok
from luduo_manager.api.errors import (
    AUTH_1002,
    MAP_3301,
    MAP_3302,
    MAP_3307,
    MAP_3309,
    MAP_3311,
)
from luduo_manager.api.map_admin import admin_actor
from luduo_manager.mapdata.client import (
    MapDataError,
    MapDataRequestError,
    fetch_region_catalog,
)
from luduo_manager.mapdata.packages import (
    MAX_ARCHIVE_BYTES,
    VectorPackageError,
    delete_installed,
    import_zip,
    list_installed,
)
from luduo_manager.mapdata.osm_catalog import load_remote_catalog
from luduo_manager.mapdata.region_catalog import (
    RegionCatalogError,
    load_catalog_snapshot,
    reset_catalog_snapshot,
    sync_region_catalog,
)
from luduo_manager.models import AuditLog

vector_packages_bp = Blueprint("vector_packages", __name__)
MULTIPART_OVERHEAD_BYTES = 1024 * 1024
PUBLIC_CATALOG_FIELDS = (
    "region_code",
    "region_name",
    "package_version",
    "style_profile",
    "min_zoom",
    "max_zoom",
    "bbox",
    "attribution",
)


@vector_packages_bp.get("/map/osm-extracts")
def osm_extracts_endpoint():
    """以 OSM 镜像实际目录为准返回可下载区域，避免列表与远程不一致。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    refresh = request.args.get("refresh") in {"1", "true", "yes"}
    try:
        catalog = fetch_region_catalog(
            str(current_app.config.get("MAP_DATA_URL") or ""),
            timeout=float(
                current_app.config.get("MAP_DATA_TIMEOUT_SECONDS", 3)
            ),
        )
        regions = catalog.get("entries") if isinstance(catalog, dict) else []
    except (MapDataRequestError, MapDataError):
        regions = []
    payload = load_remote_catalog(
        Path(current_app.instance_path) / "osm_extract_catalog.json",
        regions,
        refresh=refresh,
    )
    return ok(payload)


@vector_packages_bp.get("/map/vector-catalog")
def vector_catalog_endpoint():
    """向地图页面提供公开区域包元数据，不暴露运行时目录或来源。"""
    return ok([
        {field: row.get(field) for field in PUBLIC_CATALOG_FIELDS}
        for row in list_installed(_package_root())
    ])


@vector_packages_bp.get("/map/vector-package-catalog")
def vector_package_catalog_endpoint():
    """提供有效同步快照或 map-data 内置 Organic Maps 目录。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    try:
        baseline = fetch_region_catalog(
            str(current_app.config.get("MAP_DATA_URL") or ""),
            timeout=float(
                current_app.config.get("MAP_DATA_TIMEOUT_SECONDS", 3)
            ),
        )
    except MapDataRequestError as exc:
        return error(*MAP_3301, details={"reason": str(exc)})
    except MapDataError as exc:
        return error(*MAP_3307, details={"reason": str(exc)})
    with _session() as session:
        return ok(load_catalog_snapshot(session, baseline))


@vector_packages_bp.post("/map/vector-package-catalog/sync")
def sync_vector_package_catalog_endpoint():
    """从固定 Organic Maps 官方 API 同步元数据并保存快照。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    baseline = _fetch_catalog_baseline()
    if baseline is None:
        return error(*MAP_3307, details={"reason": "内置区域目录不可用"})
    with _session() as session:
        try:
            snapshot = sync_region_catalog(session, baseline)
            _add_catalog_audit(session, actor, "map.region_catalog.sync", snapshot)
            session.commit()
        except RegionCatalogError as exc:
            session.rollback()
            return error(*MAP_3311, details={"reason": str(exc)})
    return ok(snapshot)


@vector_packages_bp.delete("/map/vector-package-catalog/sync")
def reset_vector_package_catalog_endpoint():
    """删除同步快照，恢复 map-data 内置区域目录。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    with _session() as session:
        removed = reset_catalog_snapshot(session)
        if removed:
            _add_catalog_audit(
                session,
                actor,
                "map.region_catalog.reset",
                {"revision": None, "entries": []},
            )
        session.commit()
    baseline = _fetch_catalog_baseline()
    if baseline is None:
        return error(*MAP_3307, details={"reason": "内置区域目录不可用"})
    return ok({
        "reset": removed,
        "catalog": baseline,
    })


@vector_packages_bp.get("/map/vector-packages")
def list_vector_packages_endpoint():
    """列出运行时已安装的矢量区域包。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    return ok(list_installed(_package_root()))


@vector_packages_bp.post("/map/vector-packages")
def import_vector_package_endpoint():
    """上传 ZIP；校验通过后激活到 map-data 的只读运行时目录。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return error(*MAP_3301, details={"reason": "缺少矢量包 ZIP 文件"})
    if (
        request.content_length
        and request.content_length > MAX_ARCHIVE_BYTES + MULTIPART_OVERHEAD_BYTES
    ):
        return error(*MAP_3309)
    expected_region = str(request.form.get("region") or "").strip() or None
    try:
        with tempfile.TemporaryDirectory(prefix="pseudos-vector-package-") as tmp:
            archive = Path(tmp) / "package.zip"
            upload.save(archive)
            row = import_zip(
                _package_root(),
                archive,
                expected_region=expected_region,
            )
        _record_audit(actor, "map.package.import", row)
    except VectorPackageError as exc:
        return error(*MAP_3301, details={"reason": str(exc)})
    except OSError:
        return error(*MAP_3301, details={"reason": "矢量包临时文件写入失败"})
    return ok(row, status=201)


@vector_packages_bp.delete("/map/vector-packages/<region>")
def delete_vector_package_endpoint(region: str):
    """把区域包移入可恢复的 ``.trash-*`` 目录。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    root = _package_root()
    metadata = next(
        (row for row in list_installed(root) if row["region_code"] == region),
        {"region_code": region},
    )
    try:
        deleted = delete_installed(root, region)
    except (VectorPackageError, OSError) as exc:
        return error(*MAP_3301, details={"reason": str(exc)})
    if not deleted:
        return error(*MAP_3302, details={"reason": "矢量区域包不存在"})
    _record_audit(actor, "map.package.delete", metadata)
    return ok({"region_code": region, "deleted": True})


def _package_root() -> Path:
    """解析运行时包目录；目录内容不得来自上传文件名或请求路径。"""
    configured = str(
        current_app.config.get("MAP_DATA_PACKAGE_ROOT") or "data/mapdata"
    )
    return Path(configured)


def _fetch_catalog_baseline() -> dict | None:
    """读取 map-data 内置目录；失败时由调用方返回明确错误。"""
    try:
        return fetch_region_catalog(
            str(current_app.config.get("MAP_DATA_URL") or ""),
            timeout=float(
                current_app.config.get("MAP_DATA_TIMEOUT_SECONDS", 3)
            ),
        )
    except (MapDataError, ValueError):
        return None


def _session():
    return current_app.extensions["db_session_factory"]()


def _record_audit(actor: str, action: str, row: dict) -> None:
    """在数据库事务内写最小化审计信息。"""
    with current_app.extensions["db_session_factory"]() as session:
        _add_audit(session, actor, action, row)
        session.commit()


def _add_audit(
    session: Session,
    actor: str,
    action: str,
    row: dict,
) -> None:
    """追加审计行；调用方负责提交事务。"""
    session.add(AuditLog(
        actor=actor,
        action=action,
        target_type="vector_map_package",
        target_id=str(row.get("region_code") or ""),
        detail=json.dumps({
            "region_code": row.get("region_code"),
            "package_version": row.get("package_version"),
            "tile_count": row.get("tile_count"),
            "result": "success",
        }, ensure_ascii=False, sort_keys=True),
    ))


def _add_catalog_audit(
    session: Session,
    actor: str,
    action: str,
    snapshot: dict,
) -> None:
    """目录审计只记录 revision、条目数和来源，不记录完整目录。"""
    session.add(AuditLog(
        actor=actor,
        action=action,
        target_type="organic_maps_region_catalog",
        target_id="official",
        detail=json.dumps({
            "revision": snapshot.get("revision"),
            "entry_count": len(snapshot.get("entries") or []),
            "sync_mode": snapshot.get("sync_mode") or "bundled",
        }, ensure_ascii=False, sort_keys=True),
    ))
