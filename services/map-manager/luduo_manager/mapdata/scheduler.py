"""矢量区域包下载任务的调度器侧执行入口。"""

from __future__ import annotations

import logging
import threading

from luduo_manager.mapdata.pulls import (
    LEASE_STALE_SECONDS,
    VectorPullError,
    execute_pull,
    recover_orphaned_jobs,
    select_startable_jobs,
)
from luduo_manager.mapdata.lifecycle import load_update_policy

logger = logging.getLogger("pseudos.mapdata.scheduler")

_running: set[str] = set()
_running_lock = threading.Lock()


def start_pending_pulls(app, *, runner=None) -> int:
    """回收孤儿任务并启动不超过并发上限的排队任务。

    ``runner`` 仅供测试注入；生产环境由独立 daemon 线程执行。
    """
    with _running_lock:
        running_ids = set(_running)
    session_factory = app.extensions["db_session_factory"]
    with session_factory() as session:
        recover_orphaned_jobs(
            session,
            running_ids=running_ids,
            stale_seconds=LEASE_STALE_SECONDS,
        )
        limit = _concurrency(app)
        slots = max(0, limit - len(running_ids))
        jobs = select_startable_jobs(
            session,
            running_ids=running_ids,
            limit=slots,
            policy=load_update_policy(session),
        )
        session.commit()
        descriptors = [(job.id, job.created_by) for job in jobs]
    if not descriptors:
        return 0
    with _running_lock:
        _running.update(str(job_id) for job_id, _actor in descriptors)
    for job_id, actor in descriptors:
        if runner is not None:
            try:
                runner(app, job_id, actor)
            finally:
                _drop_running(job_id)
        else:
            _start_worker(app, job_id, actor)
    return len(descriptors)


def _start_worker(app, job_id, actor: str) -> None:
    thread = threading.Thread(
        target=_worker,
        args=(app, job_id, actor),
        daemon=True,
        name=f"vector-package-pull-{job_id}",
    )
    thread.start()


def _worker(app, job_id, actor: str) -> None:
    try:
        execute_pull(
            app.extensions["db_session_factory"],
            job_id,
            root=app.config["MAP_DATA_PACKAGE_ROOT"],
            actor=actor,
            timeout_seconds=int(
                app.config.get(
                    "MAP_PACKAGE_PULL_TIMEOUT_SECONDS",
                    300,
                )
            ),
        )
        logger.info("矢量区域包下载任务结束：%s", job_id)
    except VectorPullError as error:
        # 多实例竞争时未领到任务的实例属于正常路径，不应记为失败。
        logger.info("矢量区域包下载任务未由本实例执行：%s %s", job_id, error)
    except Exception as error:
        logger.warning("矢量区域包下载任务失败：%s %s", job_id, error)
    finally:
        _drop_running(job_id)


def _drop_running(job_id) -> None:
    with _running_lock:
        _running.discard(str(job_id))


def _concurrency(app) -> int:
    return max(
        1,
        int(app.config.get("MAP_PACKAGE_PULL_CONCURRENCY", 2)),
    )
