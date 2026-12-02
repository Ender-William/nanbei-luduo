"""矢量区域包更新策略、手动检查和可恢复回滚端点。"""

from __future__ import annotations

import json

from flask import Blueprint, current_app, request

from luduo_manager.api.envelope import error, ok
from luduo_manager.api.errors import AUTH_1002, MAP_3301, MAP_3311, MAP_3312
from luduo_manager.api.map_admin import admin_actor
from luduo_manager.mapdata.lifecycle import (
    VectorLifecycleError,
    check_all_updates,
    check_region_update,
    ignore_update,
    list_update_status,
    load_update_policy,
    rollback_installed,
    save_update_policy,
)
from luduo_manager.models import AuditLog

vector_package_lifecycle_bp = Blueprint(
    "vector_package_lifecycle",
    __name__,
)


@vector_package_lifecycle_bp.get("/map/vector-package-update-policy")
def get_update_policy_endpoint():
    """读取自动检查策略；默认关闭。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _session() as session:
        return ok(load_update_policy(session))


@vector_package_lifecycle_bp.put("/map/vector-package-update-policy")
def save_update_policy_endpoint():
    """保存检查开关、间隔、时段和时区。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    payload = _payload()
    with _session() as session:
        try:
            value = save_update_policy(session, payload)
            _add_audit(
                session,
                actor,
                "map.vector_package.update.policy",
                "policy",
                {
                    "check_enabled": value["check_enabled"],
                    "interval_hours": value["check_interval_hours"],
                },
            )
            session.commit()
        except VectorLifecycleError as exc:
            session.rollback()
            return error(*MAP_3301, details={"reason": str(exc)})
    return ok(value)


@vector_package_lifecycle_bp.get("/map/vector-package-updates")
def list_updates_endpoint():
    """列出已安装包、最近检查与回滚可用性。"""
    if admin_actor() is None:
        return error(*AUTH_1002)
    with _session() as session:
        return ok(list_update_status(session, _package_root()))


@vector_package_lifecycle_bp.post("/map/vector-package-updates/check")
def check_updates_endpoint():
    """立即检查全部或单个区域；手动检查不受自动时段限制。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    payload = _payload()
    region = str(payload.get("region_code") or "").strip()
    with _session() as session:
        try:
            result = (
                {
                    "checked": 1,
                    "results": [check_region_update(
                        session,
                        _package_root(),
                        region,
                        fetch_head=_head_fetcher(),
                    )],
                }
                if region
                else check_all_updates(
                    session,
                    _package_root(),
                    fetch_head=_head_fetcher(),
                )
            )
            session.commit()
        except VectorLifecycleError as exc:
            session.rollback()
            return error(*MAP_3311, details={"reason": str(exc)})
        _add_audit(
            session,
            actor,
            "map.vector_package.update.check",
            region or "all",
            {
                "checked": result["checked"],
                "update_count": sum(
                    1 for row in result["results"]
                    if row.get("update_available")
                ),
            },
        )
        session.commit()
    return ok(result)


@vector_package_lifecycle_bp.post(
    "/map/vector-package-updates/<region>/ignore"
)
def ignore_update_endpoint(region: str):
    """忽略当前更新提示，直到上游指纹再次变化。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    try:
        with _session() as session:
            row = ignore_update(session, _package_root(), region)
            _add_audit(
                session,
                actor,
                "map.vector_package.update.ignore",
                row["region_code"],
                {"region_code": row["region_code"]},
            )
            session.commit()
    except VectorLifecycleError as exc:
        return error(*MAP_3311, details={"reason": str(exc)})
    return ok(row)


@vector_package_lifecycle_bp.post(
    "/map/vector-package-rollback/<region>"
)
def rollback_endpoint(region: str):
    """恢复最近一次替换前的区域包。"""
    actor = admin_actor()
    if actor is None:
        return error(*AUTH_1002)
    try:
        row = rollback_installed(_package_root(), region)
    except VectorLifecycleError as exc:
        if "备份" in str(exc):
            return error(*MAP_3312, details={"reason": str(exc)})
        return error(*MAP_3301, details={"reason": str(exc)})
    with _session() as session:
        _add_audit(
            session,
            actor,
            "map.vector_package.rollback",
            row["region_code"],
            {
                "region_code": row["region_code"],
                "package_version": row["package_version"],
            },
        )
        session.commit()
    return ok(row)


def _head_fetcher():
    return current_app.extensions.get("vector_package_head_fetcher")


def _payload() -> dict:
    payload = request.get_json(silent=True)
    return payload if isinstance(payload, dict) else {}


def _session():
    return current_app.extensions["db_session_factory"]()


def _package_root():
    return current_app.config["MAP_DATA_PACKAGE_ROOT"]


def _add_audit(
    session,
    actor: str,
    action: str,
    target_id: str,
    detail: dict,
) -> None:
    session.add(AuditLog(
        actor=actor,
        action=action,
        target_type="vector_map_package",
        target_id=target_id[:64],
        detail=json.dumps(detail, ensure_ascii=False, sort_keys=True),
    ))
