"""按服务器预设的数据清单检查、同步和离线校验。"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
import tomllib
import uuid
from pathlib import Path

from luduo_sync import impact, sources
from luduo_sync.store import DataError, Store, atomic_write, canonical, decode_index

LOGGER = logging.getLogger(__name__)
ID = re.compile("[a-f0-9]{32}")
ACTIONS = {"check", "download", "verify", "impact"}
HISTORY_LIMIT = 20
PROGRESS_INTERVAL = 0.8


class Canceled(Exception):
    """任务已确认取消，保留原索引和传输断点。"""


class Busy(DataError):
    """同一数据集只允许一个后台操作。"""


class SourceJobs:
    def __init__(self, state: Path, plan: str | None, cache: Path, *,
                 maps: Path | None = None, display: Path | None = None):
        self.maps = maps
        self.display = display
        self.plan = Path(plan).resolve() if plan else None
        self.store = Store(cache)
        self.history = state / "source-jobs"
        self.history.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._running = None
        self._cancel_by = None
        self._committing = False
        self._recover()

    def _save(self, job):
        with self._lock:
            if self._running == job["id"] and self._cancel_by:
                job.update(cancel_requested=True, canceled_by=self._cancel_by)
            atomic_write(self.history / (job["id"] + ".json"), canonical(job))

    def _records(self):
        for file in sorted(self.history.glob("*.json"), key=lambda p: p.stat().st_mtime_ns, reverse=True):
            if not ID.fullmatch(file.stem) or file.is_symlink():
                continue
            try:
                item = json.loads(file.read_bytes())
                if isinstance(item, dict) and item.get("id") == file.stem:
                    yield item
            except (ValueError, OSError):
                LOGGER.warning("忽略损坏的原料任务记录 %s", file.stem)

    def _recover(self):
        for item in self._records():
            if item.get("status") in {"running", "queued"}:
                item.update(status="failed", finished_at=time.time(), error="进程已重启，请重新发起以复用断点")
                self._save(item)

    def get(self, key):
        if not ID.fullmatch(key):
            return None
        with self._lock:
            path = self.history / (key + ".json")
            if path.is_file() and not path.is_symlink():
                return json.loads(path.read_bytes())
        return None

    def status(self):
        recent = []
        with self._lock:
            for job in self._records():
                recent.append({k: v for k, v in job.items() if k != "items"})
                if len(recent) >= HISTORY_LIMIT:
                    break
            return {"configured": bool(self.plan and self.plan.is_file()),
                    "running": self._running, "jobs": recent}

    def _sources(self):
        if not self.plan or not self.plan.is_file():
            raise DataError("请先在服务器配置 MAP_SOURCE_PLAN")
        try:
            with self.plan.open("rb") as file:
                return sources.parse_plan(tomllib.load(file))
        except (ValueError, OSError) as error:
            raise DataError("服务器原料计划不可用") from error

    def paths(self):
        return [entry.path for entry in self._sources()]

    def submit(self, action: str, actor: str, *, select=None):
        if action not in ACTIONS:
            raise DataError("不支持的同步操作")
        with self._lock:
            if self._running:
                raise Busy("已有原料同步任务进行中")
            plan = [] if action in {"verify", "impact"} else self._sources()
            chosen = sources.select_sources(plan, select)
            item = {"id": uuid.uuid4().hex, "actor": actor, "action": action,
                    "status": "queued", "created_at": time.time(), "total": len(chosen)}
            if select:
                item["select"] = list(select)
            self._save(item)
            self._running = item["id"]
            self._cancel_by = None
            self._committing = False
            thread = threading.Thread(target=self._execute, args=(dict(item), chosen),
                                      name="map-source-sync", daemon=True)
            try:
                thread.start()
            except RuntimeError:
                self._running = None
                self._save(dict(item, status="failed", error="无法创建同步线程"))
                raise DataError("无法创建同步线程") from None
            return item

    def cancel(self, key: str, actor: str):
        with self._lock:
            row = self.get(key)
            if row is None:
                return None
            if key != self._running or self._committing or row["action"] not in {"check", "download"}:
                raise Busy("任务已结束、正在提交或不支持取消")
            self._cancel_by = self._cancel_by or actor
            self._save(row)
            return row

    def _checkpoint(self):
        with self._lock:
            if self._cancel_by:
                raise Canceled()

    def _download(self, item, plan):
        last_saved = None

        def progress(row):
            nonlocal last_saved
            self._checkpoint()
            last_saved = None
            item.update(current=row["path"], started=item.get("started", 0) + 1, current_bytes=0,
                        current_size=row.get("bytes"), current_state=row["state"], stage="downloading")
            item["completed"] = item["started"] - 1
            self._save(item)

        def transfer(size, total):
            nonlocal last_saved
            self._checkpoint()
            now = time.monotonic()
            item["current_bytes"] = size
            if last_saved is None or size == total or now - last_saved >= PROGRESS_INTERVAL:
                self._save(item)
                last_saved = now

        def begin_commit():
            # 与取消请求共用一把锁，接受取消后不能再进入切换索引阶段。
            with self._lock:
                self._checkpoint()
                self._committing = True
                item.update(completed=len(plan), stage="committing")
                self._save(item)

        item["sha256"] = sources.sync(self.store, plan, progress, transfer=transfer,
                                      checkpoint=self._checkpoint, before_commit=begin_commit,
                                      select=item.get("select"))

    def _run(self, item, plan):
        if item["action"] == "impact":
            item.update(impact.report(self.store, self.maps, self.display))
            item["total"] = len(item["items"])
            return
        if item["action"] == "check":
            options = {"select": item["select"]} if "select" in item else {}
            rows = sources.check(self.store, plan, self._checkpoint, **options)
            item.update(items=rows, total=len(rows))
            if any(row["state"] == "unreachable" for row in rows):
                raise DataError("部分原料无法检查，详见任务结果")
            return
        if item["action"] == "download":
            self._download(item, plan)
            return
        raw = self.store.read_index()
        checked = self.store.verify(decode_index(raw))
        item.update(total=len(checked), sha256=hashlib.sha256(raw).hexdigest())

    def _execute(self, item, plan):
        try:
            item.update(status="running", started_at=time.time())
            self._save(item)
            self._run(item, plan)
            item["status"] = "completed"
        except Canceled:
            item["status"] = "canceled"
        except DataError as error:
            item.update(status="failed", error=str(error))
        except Exception:
            LOGGER.exception("原料任务失败 %s", item["id"])
            item.update(status="failed", error="同步失败，请检查服务日志和存储空间")
        finally:
            with self._lock:
                if self._cancel_by:
                    item["status"] = "canceled"
                    item.pop("error", None)
                item.update(stage=item["status"], finished_at=time.time())
                try:
                    self._save(item)
                finally:
                    self._running = None
                    self._cancel_by = None
                    self._committing = False
