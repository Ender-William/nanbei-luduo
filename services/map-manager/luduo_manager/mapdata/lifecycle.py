"""矢量区域包的更新检查、用户时段与可恢复回滚。

默认不检查、不下载。用户启用后只在配置的本地时段内做 HEAD 检查，
发现 ETag/Last-Modified 变化时只记录“可更新”，下载仍由用户创建任务。
"""

from __future__ import annotations

import logging
import re
import urllib.error
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy.orm import Session

from . import package_transport, revisions

from luduo_manager.mapdata.packages import REGION_PATTERN, list_installed
from luduo_manager.mapdata.pulls import (
    VectorPullError,
    expand_source_url,
    load_package_source,
)
from luduo_manager.mapdata.window import is_within_update_window
from luduo_manager.models import SystemSetting

logger = logging.getLogger("pseudos.mapdata.lifecycle")

POLICY_SETTING_KEY = "map.vector_package_update"
CHECKS_SETTING_KEY = "map.vector_package_update_checks"
DEFAULT_POLICY = {
    "check_enabled": False,
    "check_interval_hours": 24,
    "window_start": "02:00",
    "window_end": "05:00",
    "window_timezone": "Asia/Shanghai",
    "last_run_at": None,
}
MIN_INTERVAL_HOURS = 1
MAX_INTERVAL_HOURS = 24 * 30
HEAD_TIMEOUT_SECONDS = 8
TIME_PATTERN = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


class VectorLifecycleError(ValueError):
    """更新策略、上游检查或回滚状态不合法。"""


HeadFetcher = Callable[[str], dict]


def load_update_policy(session: Session) -> dict:
    """读取用户更新策略；缺失或损坏时使用默认关闭。"""
    row = session.get(SystemSetting, POLICY_SETTING_KEY)
    value = row.value if row is not None else {}
    if not isinstance(value, dict):
        value = {}
    return _normalize_policy(value)


def save_update_policy(session: Session, payload: dict) -> dict:
    """保存用户策略并校验间隔、时段和时区。"""
    current = load_update_policy(session)
    value = _normalize_policy({
        **current,
        **payload,
        "last_run_at": current.get("last_run_at"),
    })
    _write_setting(session, POLICY_SETTING_KEY, value)
    return value


def is_check_due(policy: dict, now: datetime | None = None) -> bool:
    """判断是否启用、处于用户时段且已超过检查间隔。"""
    if not policy.get("check_enabled"):
        return False
    moment = now or datetime.now(timezone.utc)
    if not is_within_update_window(policy, moment):
        return False
    last_run = _parse_last_run(policy.get("last_run_at"))
    if last_run is None:
        return True
    interval = timedelta(hours=int(policy["check_interval_hours"]))
    return _as_utc(moment) - last_run >= interval


def check_region_update(
    session: Session,
    root: str | Path,
    region_code: str,
    *,
    fetch_head: HeadFetcher | None = None,
    now: datetime | None = None,
) -> dict:
    """对单个已安装区域做 HEAD 检查并记录指纹。"""
    region = str(region_code or "").strip()
    installed = _installed_row(root, region)
    source = load_package_source(session)
    if not source["enabled"] or not source["url_template"]:
        raise VectorLifecycleError("矢量包来源未启用，无法检查更新")
    try:
        url = expand_source_url(
            source["url_template"],
            region,
            installed["region_name"],
            source["default_version"] or "latest",
        )
    except VectorPullError as error:
        raise VectorLifecycleError(str(error)) from error
    head = (fetch_head or _fetch_head)(url)
    fingerprint = _fingerprint(head)
    previous = _checks(session).get(region)
    remote_version = head.get("package_version")
    same = bool(previous and fingerprint and previous.get("fingerprint") == fingerprint)
    ignored_at = previous.get("ignored_at") if same else None
    if remote_version:
        update_available = not ignored_at and installed["package_version"] != remote_version
    else:
        update_available = bool(previous and previous.get("fingerprint") and fingerprint and not same)
    checked_at = (now or datetime.now(timezone.utc)).isoformat()
    row = {
        "region_code": region,
        "region_name": installed["region_name"],
        "package_version": installed["package_version"],
        "checked_at": checked_at,
        "fingerprint": fingerprint,
        "remote_version": remote_version,
        "sha256": head.get("sha256"),
        "ignored_at": ignored_at,
        "etag": head.get("etag"),
        "last_modified": head.get("last_modified"),
        "remote_size": _remote_size(head),
        "update_available": update_available,
    }
    _store_check(session, row)
    return row


def list_update_status(session: Session, root: str | Path) -> list[dict]:
    """合并已安装包、最近检查和本地备份状态。"""
    checks = _checks(session)
    return [
        {
            **row,
            **_availability(checks.get(row["region_code"], {}), row["package_version"]),
            "checked_at": checks.get(
                row["region_code"], {}
            ).get("checked_at"),
            "remote_size": checks.get(
                row["region_code"], {}
            ).get("remote_size"),
            "has_backup": bool(revisions.state(Path(root) / row["region_code"])["history"]
                               or _backup_dirs(root, row["region_code"])),
        }
        for row in list_installed(root)
    ]


def _availability(record: dict, installed: str) -> dict:
    remote = record.get("remote_version")
    available = bool(record.get("update_available"))
    if remote:
        available = not record.get("ignored_at") and remote != installed
    return {"remote_version": remote, "sha256": record.get("sha256"), "update_available": available}


def ignore_update(
    session: Session,
    root: str | Path,
    region_code: str,
) -> dict:
    """忽略当前检查结果；上游指纹再次变化时仍会重新提示。"""
    region = str(region_code or "").strip()
    installed = _installed_row(root, region)
    checks = _checks(session)
    current = checks.get(region)
    if not current:
        raise VectorLifecycleError("该区域尚未检查更新")
    current["update_available"] = False
    current["ignored_at"] = datetime.now(timezone.utc).isoformat()
    _store_check(session, current)
    return {
        **installed,
        "update_available": False,
        "checked_at": current.get("checked_at"),
        "remote_size": current.get("remote_size"),
    }


def check_due_updates(
    session: Session,
    root: str | Path,
    *,
    now: datetime | None = None,
    fetch_head: HeadFetcher | None = None,
) -> dict:
    """按策略检查所有已安装区域；单项失败不阻断其他区域。"""
    policy = load_update_policy(session)
    moment = now or datetime.now(timezone.utc)
    if not is_check_due(policy, moment):
        return {"checked": 0, "results": []}
    result = check_all_updates(
        session,
        root,
        now=moment,
        fetch_head=fetch_head,
    )
    policy["last_run_at"] = moment.isoformat()
    _write_setting(session, POLICY_SETTING_KEY, policy)
    return result


def check_all_updates(
    session: Session,
    root: str | Path,
    *,
    now: datetime | None = None,
    fetch_head: HeadFetcher | None = None,
) -> dict:
    """手动检查全部已安装区域，不受自动检查时段限制。"""
    results = []
    for row in list_installed(root):
        try:
            results.append(check_region_update(
                session,
                root,
                row["region_code"],
                fetch_head=fetch_head,
                now=now,
            ))
        except (VectorLifecycleError, OSError) as error:
            results.append({
                "region_code": row["region_code"],
                "region_name": row["region_name"],
                "error": str(error),
            })
            logger.warning(
                "矢量包更新检查失败：region=%s error=%s",
                row["region_code"],
                error,
            )
    return {"checked": len(results), "results": results}


def rollback_installed(root: str | Path, region_code: str) -> dict:
    """恢复最近一次替换前的包；当前包移入可恢复目录。"""
    region = str(region_code or "").strip()
    if not REGION_PATTERN.fullmatch(region):
        raise VectorLifecycleError("地图区域代码不合法")
    base = Path(root)
    with revisions.PUBLICATION_LOCK:
        if revisions.rollback(base / region):
            return _installed_row(base, region)
        return _rollback_legacy(base, region)


def _rollback_legacy(base: Path, region: str) -> dict:
    backups = _backup_dirs(base, region)
    if not backups:
        raise VectorLifecycleError("该区域没有可用的回滚备份")
    current = base / region
    restore = backups[-1]
    keep = base / f".rollback-{region}-{uuid.uuid4().hex}"
    try:
        if current.exists():
            current.rename(keep)
        restore.rename(current)
    except OSError as error:
        if not current.exists() and keep.exists():
            keep.rename(current)
        raise VectorLifecycleError("矢量包回滚失败") from error
    row = _installed_row(base, region)
    logger.info(
        "矢量包已回滚：region=%s version=%s",
        region,
        row["package_version"],
    )
    return row


def _normalize_policy(value: dict) -> dict:
    interval = value.get(
        "check_interval_hours", DEFAULT_POLICY["check_interval_hours"]
    )
    if isinstance(interval, bool) or not isinstance(interval, int):
        raise VectorLifecycleError("检查间隔必须是整数小时")
    if not MIN_INTERVAL_HOURS <= interval <= MAX_INTERVAL_HOURS:
        raise VectorLifecycleError("检查间隔必须在 1–720 小时之间")
    start = _time_value(value.get("window_start", DEFAULT_POLICY["window_start"]))
    end = _time_value(value.get("window_end", DEFAULT_POLICY["window_end"]))
    zone = str(value.get(
        "window_timezone", DEFAULT_POLICY["window_timezone"]
    ) or "").strip()
    try:
        ZoneInfo(zone)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise VectorLifecycleError("更新时段时区不合法") from error
    return {
        "check_enabled": bool(value.get("check_enabled", False)),
        "check_interval_hours": interval,
        "window_start": start,
        "window_end": end,
        "window_timezone": zone,
        "last_run_at": value.get("last_run_at"),
    }


def _time_value(value) -> str:
    text = str(value or "").strip()
    if not TIME_PATTERN.fullmatch(text):
        raise VectorLifecycleError("更新时段必须使用 HH:MM")
    return text


def _as_utc(moment: datetime) -> datetime:
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _parse_last_run(value) -> datetime | None:
    if not value:
        return None
    try:
        return _as_utc(datetime.fromisoformat(str(value)))
    except ValueError:
        return None


def _checks(session: Session) -> dict:
    row = session.get(SystemSetting, CHECKS_SETTING_KEY)
    value = row.value if row is not None else {}
    regions = value.get("regions") if isinstance(value, dict) else {}
    return dict(regions) if isinstance(regions, dict) else {}


def _store_check(session: Session, row: dict) -> None:
    checks = _checks(session)
    checks[row["region_code"]] = row
    _write_setting(session, CHECKS_SETTING_KEY, {"regions": checks})


def _write_setting(session: Session, key: str, value: dict) -> None:
    row = session.get(SystemSetting, key)
    if row is None:
        session.add(SystemSetting(key=key, value=value))
    else:
        row.value = value
    session.flush()


def _installed_row(root: str | Path, region: str) -> dict:
    for row in list_installed(root):
        if row["region_code"] == region:
            return row
    raise VectorLifecycleError("该区域尚未安装矢量包")


def _backup_dirs(root: str | Path, region: str) -> list[Path]:
    base = Path(root)
    if not base.is_dir():
        return []
    return sorted(
        (
            path for path in base.iterdir()
            if path.is_dir() and path.name.startswith(f".backup-{region}-")
        ),
        key=lambda path: path.stat().st_mtime,
    )


def _fingerprint(head: dict) -> str | None:
    for field in ("sha256", "etag", "last_modified"):
        value = str(head.get(field) or "").strip()
        if value:
            return f"{field}:{value}"
    size = _remote_size(head)
    return f"size:{size}" if size is not None else None


def _remote_size(head: dict) -> int | None:
    value = head.get("content_length")
    if value is None:
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed >= 0 else None


def _fetch_head(url: str) -> dict:
    try:
        with package_transport.response(url, "HEAD", HEAD_TIMEOUT_SECONDS) as response:
            checksum = response.headers.get("X-Map-Package-SHA256")
            if checksum and not re.fullmatch("[a-f0-9]{64}", checksum):
                raise VectorLifecycleError("上游 SHA-256 响应头无效")
            return {
                "status": response.status,
                "package_version": urllib.parse.unquote(response.headers.get("X-Map-Package-Version", "")) or None,
                "sha256": checksum,
                "etag": response.headers.get("ETag"),
                "last_modified": response.headers.get("Last-Modified"),
                "content_length": response.headers.get("Content-Length"),
            }
    except urllib.error.HTTPError as error:
        error.close()
        raise VectorLifecycleError(f"矢量包更新检查失败 HTTP {error.code}") from error
    except (ValueError, OSError) as error:
        raise VectorLifecycleError(
            "矢量包上游更新检查失败"
        ) from error
