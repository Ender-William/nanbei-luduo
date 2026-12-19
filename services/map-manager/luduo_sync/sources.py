"""原料更新。按完整计划发布快照，失败后旧快照仍可用于断网制图。"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .http import Remote, download, probe
from .locking import writer_lock
from .providers import Source, parse_plan
from .store import FORMAT, DataError, Store, atomic_write, canonical, decode_index, digest, linked, validate_path

__all__ = ["Source", "check", "parse_plan", "select_sources", "sync", "validate_source"]
GRID_BYTES = {2 * n * n for n in (1201, 3601)}
MAX_JSON = 32 * 1024**2
MAX_WORKERS = 3


def _validate_json(path: Path):
    if path.stat().st_size > MAX_JSON:
        raise DataError("区域元数据过大")
    with path.open(encoding="utf-8-sig") as file:
        if not isinstance(json.load(file), dict):
            raise DataError("区域目录格式无效")


def _validate_zip(path: Path):
    with zipfile.ZipFile(path) as archive:
        if not archive.namelist() or any(info.flag_bits & 1 for info in archive.infolist()):
            raise DataError("数据源 ZIP 为空或需要密码")
        if sum(info.file_size for info in archive.infolist()) > 32 * 1024**3:
            raise DataError("原料 ZIP 展开后过大")
        if archive.testzip():
            raise DataError("数据源 ZIP 损坏")


def validate_source(name: str, part: Path) -> None:
    """校验公开数据格式，阻止 HTML 登录页、半截 ZIP 或无效高程网格进入快照。"""
    try:
        with part.open("rb") as file:
            header = file.read(64)
        if not header or header.lstrip().startswith(b"<"):
            raise DataError(f"不是有效的原料文件 {name}")
        if name.endswith(".osm.pbf") and b"OSMHeader" not in header:
            raise DataError(f"无效 OSM PBF {name}")
        if name.endswith(".ttf") and not header.startswith((b"\0\1\0\0", b"OTTO", b"ttcf")):
            raise DataError(f"字体格式错误 {name}")
        if name.endswith(".hgt.gz"):
            with gzip.open(part, "rb") as grid:
                if len(grid.read(max(GRID_BYTES) + 1)) not in GRID_BYTES:
                    raise DataError(f"高程网格尺寸错误 {name}")
        if name.endswith((".json", "countries_meta.txt")):
            _validate_json(part)
        if name.endswith(".zip"):
            _validate_zip(part)
    except (OSError, EOFError, zipfile.BadZipFile, zlib.error, UnicodeError,
            json.JSONDecodeError, RecursionError) as exc:
        raise DataError(f"原料文件损坏 {name}") from exc


def _inspect(cache: Store, source: Source, old: dict | None):
    row = {"path": source.path, "url": source.url}
    try:
        remote = probe(source.url)
    except DataError as error:
        return dict(row, state="unreachable", error=str(error)), None
    status = cache.status(old) if old else "missing"
    if status == "current":
        if old.get("url") != source.url or (source.sha256 and old["sha256"] != source.sha256):
            status = "update"
        else:
            status = remote.compare(old)
    return dict(row, state=status, bytes=remote.size,
                etag=remote.etag, modified=remote.modified), remote


def _previous(cache: Store):
    items = cache.entries(optional=True)
    if any(item["kind"] != "source" for item in items):
        raise DataError("请将制图原料和成品发布目录分开")
    return {item["path"]: item for item in items}


def select_sources(plan: list[Source], names: list[str] | None) -> list[Source]:
    """精确路径或目录前缀，所有条件都必须命中同一份本地配置。"""
    if not names:
        return plan
    chosen = set()
    for name in names:
        if not isinstance(name, str):
            raise DataError("原料选择中只能包含字符串路径")
        validate_path(name.removesuffix("/"))
        matches = {p.path for p in plan if p.path == name or (name.endswith("/") and p.path.startswith(name))}
        if not matches:
            raise DataError("计划中没有指定的原料路径 " + name)
        chosen.update(matches)
    return [p for p in plan if p.path in chosen]


def check(cache: Store, plan: list[Source], checkpoint=None, *, select=None) -> list[dict]:
    plan = select_sources(plan, select)
    old = _previous(cache)

    def inspect(source: Source):
        if checkpoint:
            checkpoint()
        return _inspect(cache, source, old.get(source.path))[0]

    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        rows = list(pool.map(inspect, plan))
    if select:
        return rows
    remaining = set(old) - {source.path for source in plan}
    rows.extend({"path": path, "state": "removed", "bytes": old[path]["bytes"]} for path in sorted(remaining))
    return rows


def _recover(cache: Store, receipt: Path, source: Source, remote: Remote) -> dict | None:
    if linked(receipt.parent) or linked(receipt):
        raise DataError("断点记录不允许指向外部")
    if not receipt.is_file() or receipt.stat().st_size > 16384:
        return None
    try:
        item, = decode_index(receipt.read_bytes())
        if (item.get("url") == source.url and item["path"] == source.path
                and item["kind"] == "source" and remote.compare(item) == "current"
                and (not source.sha256 or item["sha256"] == source.sha256)
                and cache.status(item) == "current"):
            return item
    except ValueError:
        pass
    return None


def _save(cache: Store, source: Source, remote: Remote, refresh: bool, transfer=None) -> dict:
    identity = [source.path, source.url, remote.size, remote.validator, source.sha256]
    key = hashlib.sha256(canonical(identity)).hexdigest()
    part = cache.root / ".partial" / f"{key}.part"
    receipt = part.with_suffix(".json")
    if not refresh and (item := _recover(cache, receipt, source, remote)):
        return item
    info = download(source.url, part, remote, source.sha256, progress=transfer)
    try:
        validate_source(source.path, part)
    except DataError:
        part.unlink(missing_ok=True)
        raise
    item = dict(path=source.path, kind="source", url=source.url, sha256=digest(part),
                bytes=info.size, etag=info.etag, modified=info.modified)
    target = cache.blob(item)
    target.parent.mkdir(parents=True, exist_ok=True)
    os.replace(part, target)
    atomic_write(receipt, canonical({"format": FORMAT, "items": [item]}))
    return item


def sync(cache: Store, plan: list[Source], progress=None, *, refresh=False,
         transfer=None, checkpoint=None, before_commit=None, select=None) -> str:
    plan = select_sources(plan, select)
    with writer_lock(cache.root):
        old = _previous(cache)
        affected = {source.path for source in plan}
        complete = [row for path, row in old.items() if path not in affected] if select else []
        for source in plan:
            if checkpoint:
                checkpoint()
            row, remote = _inspect(cache, source, old.get(source.path))
            if progress:
                progress(row)
            if remote is None:
                raise DataError(f"{source.path} {row['error']}")
            if row["state"] == "current" and not refresh:
                complete.append(old[source.path])
            else:
                complete.append(_save(cache, source, remote, refresh, transfer))
        if before_commit:
            before_commit()
        return cache.commit(complete)
