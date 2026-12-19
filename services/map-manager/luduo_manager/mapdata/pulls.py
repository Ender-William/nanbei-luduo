"""矢量区域包下载来源、持久化任务与控制状态。"""

from __future__ import annotations

import errno
import hashlib
import http.client
import json
import logging
import re
import time
import uuid
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable
from urllib.parse import quote, urlsplit, urlunsplit

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from luduo_manager.mapdata.packages import (
    MAX_ARCHIVE_BYTES,
    REGION_PATTERN,
    VectorPackageError,
    import_zip,
)
from luduo_manager.models import AuditLog, SystemSetting
from luduo_manager.models.mapdata import (
    PULL_APPLIED,
    PULL_DOWNLOADING,
    PULL_FAILED,
    PULL_PAUSED,
    PULL_QUEUED,
    VectorPackagePullJob,
)
from luduo_manager.mapdata.window import is_within_update_window
from luduo_sync.store import atomic_write
from . import package_transport

SOURCE_SETTING_KEY = "map.vector_package_source"
DEFAULT_SOURCE = {
    "enabled": False,
    # 成品包来源由管理员单独配置；PBF 镜像根地址属于构建接口。
    "url_template": "",
    "default_version": "latest",
}
CHECKSUM_PATTERN = re.compile(r"^[0-9a-f]{64}$", re.I)
PARTIAL_DIRECTORY = ".pulls"
DOWNLOAD_CHUNK_BYTES = 1024 * 1024
PROGRESS_COMMIT_BYTES = 512 * 1024
PAUSE_POLL_SECONDS = 0.2
DEFAULT_PULL_TIMEOUT_SECONDS = 300
LEASE_STALE_SECONDS = 900
MAX_SCHEDULE_DAYS = 30

logger = logging.getLogger("pseudos.mapdata.pulls")


class VectorPullError(ValueError):
    """矢量包下载来源、任务状态或请求参数不合法。"""


class VectorPullCanceled(VectorPullError):
    """任务被删除或状态不再允许继续。"""


Downloader = Callable[
    [str, Path, Callable[[int, int | None], None], int, Callable[[], str | None]],
    None,
]
StatusProvider = Callable[[], str | None]


def load_source_config(session: Session) -> dict:
    """读取受控下载来源；默认关闭且不发起网络请求。"""
    row = session.get(SystemSetting, SOURCE_SETTING_KEY)
    value = dict(row.value or {}) if row is not None else {}
    return {
        "enabled": bool(value.get("enabled", DEFAULT_SOURCE["enabled"])),
        "url_template": str(
            value.get("url_template", DEFAULT_SOURCE["url_template"]) or ""
        ).strip(),
        "default_version": str(
            value.get(
                "default_version",
                DEFAULT_SOURCE["default_version"],
            )
            or "latest"
        ).strip(),
    }


def save_source_config(session: Session, payload: dict) -> dict:
    """保存来源模板并立即验证，避免运行时才暴露非法地址。"""
    current = load_source_config(session)
    template = str(
        payload.get("url_template", current["url_template"]) or ""
    ).strip()
    enabled = bool(payload.get("enabled", current["enabled"]))
    if enabled and not template:
        raise VectorPullError("启用下载来源前必须填写来源模板")
    if template:
        _validate_template(template)
    value = {
        "enabled": enabled,
        "url_template": template,
        "default_version": str(
            payload.get("default_version", current["default_version"])
            or "latest"
        ).strip(),
    }
    row = session.get(SystemSetting, SOURCE_SETTING_KEY)
    if row is None:
        session.add(SystemSetting(key=SOURCE_SETTING_KEY, value=value))
    else:
        row.value = value
    session.flush()
    return value


def load_package_source(session: Session) -> dict:
    """兼容更明确的包来源命名。"""
    return load_source_config(session)


def save_package_source(session: Session, payload: dict) -> dict:
    """保存并返回受控包来源配置。"""
    return save_source_config(session, payload)


def package_source_to_dict(value: dict) -> dict:
    """规范化来源配置响应。"""
    return {
        "enabled": bool(value.get("enabled", False)),
        "url_template": str(value.get("url_template") or ""),
        "default_version": str(value.get("default_version") or "latest"),
    }


def create_pull_job(
    session: Session,
    *,
    region_code: str,
    region_name: str,
    version: str | None = None,
    expected_checksum: str | None = None,
    scheduled_at: str | datetime | None = None,
    actor: str = "system",
) -> VectorPackagePullJob:
    """按用户选择与受控来源创建一个排队下载任务。"""
    config = load_package_source(session)
    if not config["enabled"] or not config["url_template"]:
        raise VectorPullError("尚未启用矢量地图包下载来源")
    region_code = _region_code(region_code)
    region_name = str(region_name or "").strip()
    if not region_name:
        raise VectorPullError("区域名称不能为空")
    version = str(version or config["default_version"] or "latest").strip()
    checksum = str(expected_checksum or "").strip().lower()
    if checksum and not CHECKSUM_PATTERN.fullmatch(checksum):
        raise VectorPullError("SHA-256 必须是 64 位十六进制")
    _ensure_no_active_job(session, region_code)
    source_url = _expand_template(
        config["url_template"],
        region_code,
        region_name,
        version,
    )
    job = VectorPackagePullJob(
        region_code=region_code,
        region_name=region_name[:128],
        package_version=version[:64],
        source_url=source_url,
        expected_checksum=checksum or None,
        status=PULL_QUEUED,
        downloaded_bytes=0,
        scheduled_at=_scheduled_at(scheduled_at),
        created_by=str(actor or "system"),
    )
    session.add(job)
    session.flush()
    _write_audit(
        session,
        str(actor or "system"),
        "map.vector_package.pull.requested",
        job,
    )
    return job


def list_pull_jobs(session: Session) -> list[VectorPackagePullJob]:
    """按创建时间倒序列出下载任务。"""
    return list(session.scalars(
        select(VectorPackagePullJob).order_by(
            VectorPackagePullJob.created_at.desc()
        )
    ))


def pause_pull(session: Session, job_id) -> dict:
    """暂停排队或下载中的任务，partial 文件继续保留。"""
    job = _job_for_control(session, job_id)
    if job.status not in (PULL_QUEUED, PULL_DOWNLOADING):
        raise VectorPullError("只有排队或下载中的任务可以暂停")
    job.status = PULL_PAUSED
    session.flush()
    return pull_to_dict(job)


def resume_pull(session: Session, job_id) -> dict:
    """继续暂停任务；没有 worker 时由 scheduler 重新拾取。"""
    job = _job_for_control(session, job_id)
    if job.status != PULL_PAUSED:
        raise VectorPullError("只有暂停中的任务可以继续")
    job.status = PULL_QUEUED
    session.flush()
    return pull_to_dict(job)


def retry_pull(session: Session, job_id) -> dict:
    """把失败任务重新排队；已下载 partial 可用于 Range 续传。"""
    job = _job_for_control(session, job_id)
    if job.status != PULL_FAILED:
        raise VectorPullError("只有失败的任务可以重试")
    _ensure_no_active_job(session, job.region_code)
    job.status = PULL_QUEUED
    job.error = None
    session.flush()
    return pull_to_dict(job)


def delete_pull(
    session: Session,
    job_id,
    *,
    root: str | Path,
) -> dict:
    """删除任务记录与 partial；运行中的 worker 会观测到行已消失。"""
    job = _job_for_control(session, job_id)
    session.delete(job)
    session.flush()
    _remove_file(_partial_path(root, job.id))
    return {"id": str(job.id), "status": "deleted"}


def bulk_control_pulls(
    session: Session,
    job_ids,
    *,
    action: str,
    root: str | Path,
) -> dict:
    """逐项执行批量动作，返回逐项结果与失败原因。"""
    handlers = {
        "pause": pause_pull,
        "resume": resume_pull,
        "retry": retry_pull,
        "delete": lambda current, job_id: delete_pull(
            current,
            job_id,
            root=root,
        ),
    }
    handler = handlers.get(str(action or "").strip().lower())
    if handler is None:
        raise VectorPullError("不支持的传输任务操作")
    results = []
    errors = []
    for job_id in job_ids:
        try:
            results.append(handler(session, job_id))
        except (VectorPullError, ValueError) as error:
            errors.append({"id": str(job_id), "reason": str(error)})
    if not results and not errors:
        raise VectorPullError("至少选择一个传输任务")
    return {"results": results, "errors": errors}


def pull_to_dict(job: VectorPackagePullJob) -> dict:
    """序列化任务；URL 不含凭据和查询参数。"""
    return {
        "id": str(job.id),
        "region_code": job.region_code,
        "region_name": job.region_name,
        "package_version": job.package_version,
        "source_url": _public_source_url(job.source_url),
        "expected_checksum": job.expected_checksum,
        "status": job.status,
        "downloaded_bytes": job.downloaded_bytes,
        "total_bytes": job.total_bytes,
        "error": job.error,
        "created_by": job.created_by,
        "installed_at": (
            job.installed_at.isoformat() if job.installed_at else None
        ),
        "scheduled_at": (
            _aware(job.scheduled_at).isoformat() if job.scheduled_at else None
        ),
        "can_pause": job.status in (PULL_QUEUED, PULL_DOWNLOADING),
        "can_resume": job.status == PULL_PAUSED,
        "can_retry": job.status == PULL_FAILED,
        "can_delete": True,
        "created_at": job.created_at.isoformat(),
        "updated_at": job.updated_at.isoformat(),
    }


def _reserve_publication(session, session_factory, job_id):
    """解压与校验可耗时数分钟，公布前重新检查任务，并持有短暂的数据库写事务。"""
    while True:
        _wait_for_runnable(lambda: _job_status(session_factory, job_id))
        claim = session.execute(
            update(VectorPackagePullJob)
            .where(VectorPackagePullJob.id == job_id,
                   VectorPackagePullJob.status.in_((PULL_QUEUED, PULL_DOWNLOADING)))
            .values(status=PULL_DOWNLOADING, updated_at=datetime.now(timezone.utc))
        )
        if claim.rowcount == 1:
            return
        session.rollback()


def _apply(session_factory, job_id, root, target, actor, region, checksum):
    _wait_for_runnable(lambda: _job_status(session_factory, job_id))
    try:
        _verify_download(target, checksum)
    except VectorPullError:
        # 内容错误的整包不应再用作下次 Range 的前缀。
        _remove_file(target)
        raise
    size = target.stat().st_size
    with session_factory() as session:
        row = import_zip(
            root, target, expected_region=region,
            before_publish=lambda: _reserve_publication(session, session_factory, job_id),
        )
        current = session.get(VectorPackagePullJob, job_id)
        current.status = PULL_APPLIED
        current.downloaded_bytes = size
        current.total_bytes = size
        current.package_version = row["package_version"]
        current.installed_at = datetime.now(timezone.utc)
        current.error = None
        _write_audit(session, actor, "map.vector_package.pull.applied", current)
        session.commit()
        return pull_to_dict(current)


def execute_pull(
    session_factory,
    job_id,
    *,
    root: str | Path,
    actor: str,
    timeout_seconds: int = DEFAULT_PULL_TIMEOUT_SECONDS,
    downloader: Downloader | None = None,
) -> dict:
    """执行一次任务：Range 下载 → 校验 → 原子安装。

    失败不触碰已安装旧包；partial 保留给用户重试。任务被删除时
    返回 ``status=deleted``，不会重新创建数据库行。
    """
    with session_factory() as session:
        job = _job_for_control(session, job_id)
        if job.status == PULL_PAUSED:
            return pull_to_dict(job)
        if job.status == PULL_DOWNLOADING:
            # 已处于 downloading 说明另一实例已领取，本实例不得重复下载。
            raise VectorPullError("传输任务正在由其他实例执行")
        if job.status != PULL_QUEUED:
            raise VectorPullError("任务状态不允许开始下载")
        claimed = _claim_job(session, job.id)
        session.commit()
        if not claimed:
            raise VectorPullError("传输任务已被其他实例领取")
        job = session.get(VectorPackagePullJob, job_id)
        if job is None:
            raise VectorPullCanceled("传输任务已删除")
        job_id = job.id
        source_url = job.source_url
        expected_checksum = job.expected_checksum
        region_code = job.region_code
    target = _partial_path(root, job_id)
    try:
        _run_downloader(
            downloader,
            source_url,
            target,
            _progress_callback(session_factory, job_id),
            timeout_seconds,
            lambda: _job_status(session_factory, job_id),
        )
        result = _apply(session_factory, job_id, root, target, actor, region_code, expected_checksum)
        _remove_file(target)
        return result
    except VectorPullCanceled:
        _remove_file(target)
        return {"id": str(job_id), "status": "deleted"}
    except (VectorPullError, VectorPackageError, OSError) as error:
        if _job_status(session_factory, job_id) is None:
            _remove_file(target)
            return {"id": str(job_id), "status": "deleted"}
        if isinstance(error, VectorPackageError):
            _remove_file(target)
        _record_failure(session_factory, job_id, actor, error)
        raise VectorPullError(_failure_message(error)) from error


def _claim_job(session: Session, job_id) -> bool:
    """用条件 UPDATE 原子领取 queued 任务；返回是否由本调用领取成功。"""
    result = session.execute(
        update(VectorPackagePullJob)
        .where(
            VectorPackagePullJob.id == job_id,
            VectorPackagePullJob.status == PULL_QUEUED,
        )
        .values(
            status=PULL_DOWNLOADING,
            error=None,
            updated_at=datetime.now(timezone.utc),
        )
        .execution_options(synchronize_session=False)
    )
    return int(result.rowcount or 0) == 1


def _open_download(url: str, offset: int, timeout: int, validator: str):
    headers = {"Range": f"bytes={offset}-"} if offset else {}
    if offset and validator:
        headers["If-Range"] = validator
    try:
        return package_transport.response(url, "GET", timeout, **headers)
    except urllib.error.HTTPError as error:
        error.close()
        if error.code != 416 or not offset:
            raise
        # 断点可能是已传完但未入库的旧版本。仅重取一次完整对象。
        return package_transport.response(url, "GET", timeout)


def _receipt(target: Path) -> Path:
    return target.with_name(target.name + ".validator")


def _read_validator(target: Path) -> str:
    path = _receipt(target)
    if path.is_file() and not path.is_symlink() and path.stat().st_size < 4096:
        text = path.read_text("utf8")
        if text.isascii() and text.isprintable():
            return text
    return ""


def _validator(response) -> str:
    value = response.headers.get("ETag", "")
    if not value.startswith('"') or not value.endswith('"'):
        value = response.headers.get("Last-Modified", "")
    return value if value.isascii() and value.isprintable() and len(value) < 4096 else ""


def _receive(response, target, offset, previous, on_progress, status_provider):
    if response.status not in (200, 206):
        raise VectorPullError("矢量地图包响应异常")
    partial = response.status == 206
    if not offset and partial:
        raise VectorPullError("未请求续传却收到了分段响应")
    offset = offset if partial else 0
    total = _response_total(response, offset)
    checksum = response.headers.get("X-Map-Package-SHA256")
    if checksum and not CHECKSUM_PATTERN.fullmatch(checksum):
        raise VectorPullError("上游 SHA-256 响应头无效")
    validator = _validator(response)
    if partial and previous and validator != previous:
        _remove_file(target)
        raise VectorPullError("续传时地图版本已变化，请重试")
    _wait_for_runnable(status_provider)
    if not partial:
        target.open("wb").close()
    atomic_write(_receipt(target), validator.encode("ascii"))
    _copy_response(response, target, offset, total, on_progress, status_provider)
    if checksum:
        try:
            _verify_download(target, checksum)
        except VectorPullError:
            _remove_file(target)
            raise


def download_file(
    url: str,
    target: Path,
    on_progress: Callable[[int, int | None], None],
    timeout_seconds: int,
    status_provider: StatusProvider,
) -> None:
    """流式下载，同一版本才续传。暂停时保留下载进度。"""
    if target.is_symlink() or target.parent.is_symlink() or _receipt(target).is_symlink():
        raise VectorPullError("拒绝链接形式的下载目录或断点文件")
    target.parent.mkdir(parents=True, exist_ok=True)
    offset = target.stat().st_size if target.exists() else 0
    try:
        old = _read_validator(target) if offset else ""
        with _open_download(url, offset, timeout_seconds, old) as response:
            _receive(response, target, offset, old, on_progress, status_provider)
    except VectorPullError:
        raise
    except urllib.error.HTTPError as error:
        error.close()
        raise VectorPullError(f"矢量地图包下载失败 HTTP {error.code}") from error
    except (OSError, ValueError, http.client.HTTPException) as error:
        message = _failure_message(error)
        if not message.startswith("磁盘空间不足"):
            message = f"矢量地图包下载失败 {message}"
        raise VectorPullError(message) from error


def _copy_response(response, target, offset, total, on_progress, status_provider):
    if total is not None and total > MAX_ARCHIVE_BYTES:
        raise VectorPullError("矢量地图包超过部署上限（64GiB）")
    with target.open("ab" if offset else "wb") as output:
        downloaded = offset
        while True:
            _wait_for_runnable(status_provider)
            chunk = response.read(DOWNLOAD_CHUNK_BYTES)
            if not chunk:
                break
            _wait_after_read(status_provider)
            downloaded += len(chunk)
            if downloaded > MAX_ARCHIVE_BYTES:
                raise VectorPullError("矢量地图包超过部署上限（64GiB）")
            output.write(chunk)
            on_progress(downloaded, total)
    if total is not None and downloaded != total:
        raise VectorPullError("矢量地图包下载长度不符")


def recover_orphaned_jobs(
    session: Session,
    *,
    running_ids: set[str],
    now: datetime | None = None,
    stale_seconds: int | None = None,
) -> int:
    """把失去心跳的 downloading 任务退回 queued。

    ``stale_seconds=None`` 保留旧的“立即回收”语义（单实例与单元测试）；
    scheduler 传入 ``LEASE_STALE_SECONDS``，只有超过租约未更新
    ``updated_at`` 的任务才回收，避免多实例部署时抢走其他实例正在
    下载的任务。
    """
    moment = _aware(now or datetime.now(timezone.utc))
    threshold = (
        None
        if stale_seconds is None
        else moment - timedelta(seconds=max(0, int(stale_seconds)))
    )
    changed = 0
    rows = session.scalars(select(VectorPackagePullJob).where(
        VectorPackagePullJob.status == PULL_DOWNLOADING
    ))
    for job in rows:
        if str(job.id) in running_ids:
            continue
        if threshold is not None:
            updated = _aware(job.updated_at) if job.updated_at else None
            if updated is not None and updated >= threshold:
                continue
        job.status = PULL_QUEUED
        changed += 1
    session.flush()
    return changed


def select_startable_jobs(
    session: Session,
    *,
    running_ids: set[str],
    limit: int,
    now: datetime | None = None,
    policy: dict | None = None,
) -> list[VectorPackagePullJob]:
    """按 FIFO 选择尚未有 worker 的 queued 任务。"""
    if limit <= 0:
        return []
    rows = session.scalars(
        select(VectorPackagePullJob)
        .where(VectorPackagePullJob.status == PULL_QUEUED)
        .order_by(VectorPackagePullJob.created_at)
    )
    moment = _aware(now or datetime.now(timezone.utc))
    selected = [
        row for row in rows
        if str(row.id) not in running_ids
        and _job_time_ready(row, moment, policy)
    ]
    return selected[:limit]


def _run_downloader(
    downloader: Downloader | None,
    url: str,
    target: Path,
    on_progress: Callable[[int, int | None], None],
    timeout_seconds: int,
    status_provider: StatusProvider,
) -> None:
    selected = downloader or download_file
    selected(url, target, on_progress, timeout_seconds, status_provider)


def _wait_for_runnable(status_provider: StatusProvider) -> str:
    while True:
        status = status_provider()
        if status is None or status not in (
            PULL_QUEUED,
            PULL_DOWNLOADING,
            PULL_PAUSED,
        ):
            raise VectorPullCanceled("传输任务已删除或停止")
        if status != PULL_PAUSED:
            return status
        time.sleep(PAUSE_POLL_SECONDS)


def _wait_after_read(status_provider: StatusProvider) -> None:
    """避免暂停在网络读取期间生效时提前提交该块的进度。"""
    status = status_provider()
    if status is None or status not in (
        PULL_QUEUED,
        PULL_DOWNLOADING,
        PULL_PAUSED,
    ):
        raise VectorPullCanceled("传输任务已删除或停止")
    if status == PULL_PAUSED:
        _wait_for_runnable(status_provider)


def _job_status(session_factory, job_id) -> str | None:
    with session_factory() as session:
        job = session.get(VectorPackagePullJob, job_id)
        return job.status if job is not None else None


def _progress_callback(session_factory, job_id):
    last_commit = 0

    def progress(downloaded: int, total: int | None) -> None:
        nonlocal last_commit
        if downloaded - last_commit < PROGRESS_COMMIT_BYTES:
            return
        with session_factory() as session:
            job = session.get(VectorPackagePullJob, job_id)
            if job is not None:
                job.downloaded_bytes = downloaded
                job.total_bytes = total
                session.commit()
                last_commit = downloaded

    return progress


def _response_total(response, offset: int) -> int | None:
    content_range = response.headers.get("Content-Range", "")
    length = response.headers.get("Content-Length")
    if getattr(response, "status", 200) == 206:
        match = re.fullmatch(r"bytes (\d{1,16})-(\d{1,16})/(\d{1,16})", content_range)
        if not match:
            raise VectorPullError("矢量地图包响应缺少有效的续传范围")
        start, end, total = map(int, match.groups())
        if start != offset or end != total - 1 or start > end:
            raise VectorPullError("矢量地图包续传范围与请求不一致")
        if length is not None and str(total - offset) != length:
            raise VectorPullError("矢量地图包续传长度不一致")
        return total
    if content_range:
        raise VectorPullError("矢量地图包响应状态与范围不匹配")
    if length is None:
        return None
    if not re.fullmatch("[0-9]{1,16}", length):
        raise VectorPullError("矢量地图包响应长度不合法")
    return int(length) + offset


def _verify_download(target: Path, expected_checksum: str | None) -> None:
    if not target.is_file() or target.stat().st_size == 0:
        raise VectorPullError("下载文件为空")
    if target.stat().st_size > MAX_ARCHIVE_BYTES:
        raise VectorPullError("矢量地图包超过部署上限（64GiB）")
    if not expected_checksum:
        return
    digest = hashlib.sha256()
    with target.open("rb") as handle:
        for chunk in iter(lambda: handle.read(DOWNLOAD_CHUNK_BYTES), b""):
            digest.update(chunk)
    if digest.hexdigest().lower() != expected_checksum.lower():
        raise VectorPullError("矢量地图包 SHA-256 校验失败")


def _record_failure(
    session_factory,
    job_id,
    actor: str,
    error: Exception,
) -> None:
    with session_factory() as session:
        job = session.get(VectorPackagePullJob, job_id)
        if job is None:
            return
        job.status = PULL_FAILED
        message = _failure_message(error)
        job.error = message[:2000]
        region_code = job.region_code
        _write_audit(
            session,
            actor,
            "map.vector_package.pull.failed",
            job,
        )
        session.commit()
    logger.warning(
        "矢量包下载失败：job=%s region=%s error=%s",
        job_id,
        region_code,
        message,
    )


def _failure_message(error: Exception) -> str:
    """把底层磁盘错误转换为面向用户的明确提示。"""
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return "磁盘空间不足，无法保存矢量地图包"
    return str(error)


def _write_audit(
    session: Session,
    actor: str,
    action: str,
    job: VectorPackagePullJob,
) -> None:
    session.add(AuditLog(
        actor=str(actor or "system"),
        action=action,
        target_type="vector_map_package_pull",
        target_id=str(job.id),
        detail=json.dumps({
            "region_code": job.region_code,
            "package_version": job.package_version,
            "downloaded_bytes": job.downloaded_bytes,
        }, ensure_ascii=False, sort_keys=True),
    ))


def _validate_template(template: str) -> None:
    if "{region_code}" not in template and "{region_name}" not in template:
        raise VectorPullError("成品 ZIP 模板需要区域占位符")
    _expand_template(template, "TEST", "Test", "latest")


def _scheduled_at(value: str | datetime | None) -> datetime | None:
    """解析预约时间；空值表示立即任务，最多预约 30 天。"""
    if value is None or str(value).strip() == "":
        return None
    if isinstance(value, datetime):
        parsed = value
    else:
        try:
            parsed = datetime.fromisoformat(
                str(value).strip().replace("Z", "+00:00")
            )
        except ValueError as error:
            raise VectorPullError("预约时间不是合法 ISO 时间") from error
    parsed = _aware(parsed)
    if parsed > datetime.now(timezone.utc) + timedelta(
        days=MAX_SCHEDULE_DAYS
    ):
        raise VectorPullError("预约时间不能超过 30 天")
    return parsed


def _aware(value: datetime) -> datetime:
    """把无时区时间按 UTC 解释，避免 SQLite 往返出现 naive/aware 混用。"""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _job_time_ready(
    job: VectorPackagePullJob,
    moment: datetime,
    policy: dict | None,
) -> bool:
    """立即任务随时可启动；预约任务需到期且处于用户更新时段。"""
    if job.scheduled_at is None:
        return True
    if _aware(job.scheduled_at) > moment:
        return False
    return is_within_update_window(policy, moment)


def expand_source_url(
    template: str,
    region_code: str,
    region_name: str,
    version: str = "latest",
) -> str:
    """供更新检查复用受控 URL 展开与安全校验。"""
    return _expand_template(template, region_code, region_name, version)


def _expand_template(
    template: str,
    region_code: str,
    region_name: str,
    version: str,
) -> str:
    values = {"region_code": region_code, "region_name": region_name, "version": version}

    def replace(match):
        key = match[1]
        if key not in values:
            raise VectorPullError("来源模板占位符不合法")
        return quote(values[key], safe="._-")

    expanded = re.sub(r"\{([^{}]+)\}", replace, template)
    if "{" in expanded or "}" in expanded:
        raise VectorPullError("来源模板占位符不合法")
    _validate_remote_url(expanded)
    return expanded


def _validate_remote_url(url: str) -> None:
    try:
        package_transport.origin(url)
    except ValueError as error:
        raise VectorPullError(str(error)) from error


def _public_source_url(url: str) -> str:
    try:
        parsed = urlsplit(str(url or ""))
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        query = "redacted" if parsed.query else ""
        return urlunsplit((
            parsed.scheme,
            f"{host}{port}",
            parsed.path,
            query,
            "",
        ))
    except ValueError:
        return ""


def _region_code(value) -> str:
    region = str(value or "").strip()
    if not REGION_PATTERN.fullmatch(region):
        raise VectorPullError("地图区域代码不合法")
    return region


def _ensure_no_active_job(session: Session, region_code: str) -> None:
    row = session.scalar(select(VectorPackagePullJob).where(
        VectorPackagePullJob.region_code == region_code,
        VectorPackagePullJob.status.in_((
            PULL_QUEUED,
            PULL_DOWNLOADING,
            PULL_PAUSED,
        )),
    ))
    if row is not None:
        raise VectorPullError("该区域已有正在下载的任务")


def _job_for_control(session: Session, job_id) -> VectorPackagePullJob:
    try:
        parsed_id = uuid.UUID(str(job_id))
    except (TypeError, ValueError) as error:
        raise VectorPullError("传输任务 id 不合法") from error
    job = session.get(VectorPackagePullJob, parsed_id)
    if job is None:
        raise VectorPullError("传输任务不存在")
    return job


def _partial_path(root: str | Path, job_id) -> Path:
    return Path(root) / PARTIAL_DIRECTORY / f"{job_id}.zip.part"


def _remove_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
        _receipt(path).unlink(missing_ok=True)
    except OSError as error:
        logger.debug("partial 暂未删除，等待 worker 收尾：%s %s", path.name, error)
