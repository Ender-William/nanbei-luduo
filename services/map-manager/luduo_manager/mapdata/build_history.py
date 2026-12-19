"""Persist the submission and terminal state of OSM conversion jobs."""
import json
import logging
import time
from pathlib import Path

from luduo_sync.store import atomic_write, canonical

logger = logging.getLogger(__name__)


def save(folder: Path, job: dict) -> None:
    path = folder / (job["id"] + ".json")
    atomic_write(path, canonical(job))


def recover(folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    for path in sorted(folder.glob("*.json"), key=lambda p: p.stat().st_mtime):
        try:
            if path.is_symlink() or path.stat().st_size > 4 * 1024**2:
                raise ValueError("记录过大或类型不支持")
            job = json.loads(path.read_text(encoding="utf-8"))
            if job["id"] != path.stem:
                raise ValueError("任务标识与文件不一致")
            if job["status"] not in {"failed", "succeeded"}:
                job.update(status="failed", stage="进程中断", finished_at=time.time(),
                           error="请核对已安装版本，再重新提交此区域的构建请求")
                save(folder, job)
            yield job
        except (ValueError, KeyError, TypeError, OSError, RecursionError) as error:
            logger.error("构建记录 %s 无法读取: %s", path.name, error)
