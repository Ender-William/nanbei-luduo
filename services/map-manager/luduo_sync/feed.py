"""清单更新检查与增量下载。只按 SHA-256 从同源对象路径下载。"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

from .archive import regular
from .http import Remote, check_url, download, fetch_bytes
from .locking import writer_lock
from .static import serve
from .store import DIGEST, INDEX, MAX_INDEX_BYTES, DataError, Store, decode_index, digest, publish_new_file, validate_path

__all__ = ["compare", "check_feed", "file", "pull", "serve"]


def _index(base: str, pin: str | None) -> tuple[bytes, list[dict], str]:
    check_url(base)
    raw = fetch_bytes(base.rstrip("/") + "/" + INDEX, MAX_INDEX_BYTES)
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and (not DIGEST.fullmatch(pin) or pin != fingerprint):
        raise DataError("索引 SHA-256 与指定值不符")
    return raw, decode_index(raw), fingerprint


def compare(cache: Store, items: list[dict], fingerprint: str) -> dict:
    """比较索引变化并按内容去重，区分条目变化和真正缺少的数据量。"""
    objects = {}
    missing = {}
    local = {item["path"]: item for item in cache.entries(optional=True)}
    rows = []
    for item in items:
        old = local.pop(item["path"], None)
        key = (item["sha256"], item["bytes"])
        if key not in objects:
            objects[key] = cache.status(item)
            if objects[key] != "current":
                missing[key] = item["bytes"]
        if old and old != item:
            state = "update"
        else:
            state = objects[key] if old else "missing"
        rows.append(dict(item, state=state))
    rows.extend(dict(i, state="removed") for i in local.values())
    return {"sha256": fingerprint, "items": rows, "bytes_to_fetch": sum(missing.values())}


def check_feed(cache: Store, base: str, pin: str | None = None) -> dict:
    _, items, fingerprint = _index(base, pin)
    return compare(cache, items, fingerprint)


def _condition(out: Path, item: dict) -> str:
    if not regular(out):
        if out.exists():
            raise DataError("下载目标必须是文件")
        return "missing"
    if out.stat().st_size == item["bytes"] and digest(out) == item["sha256"]:
        return "current"
    return "different"


def file(base: str, name: str, out: Path, pin: str | None = None, *, check_only: bool = False) -> dict:
    """核对或下载指定的一项，保留本地不同内容，不改变其他对象和活动索引。"""
    validate_path(name)
    _, items, fingerprint = _index(base, pin)
    item = next((i for i in items if i["path"] == name), None)
    if item is None:
        raise DataError("当前分发索引没有指定文件")
    status = _condition(out, item)
    result = dict(item, state=status, index_sha256=fingerprint, output=str(out))
    if check_only or status == "current":
        return result
    if status == "different":
        raise DataError("目标文件内容不同，已保留原文件。请指定新的输出文件名")
    staging = out.parent / ".partial"
    regular(staging)
    with writer_lock(staging):
        key = item["sha256"]
        part = staging / (key + ".part")
        download(f"{base.rstrip('/')}/objects/{key}", part, Remote(item["bytes"]), key)
        _index(base, fingerprint)
        publish_new_file(part, out)
    return dict(result, state="downloaded")


def _get_object(cache: Store, base: str, item: dict):
    key = item["sha256"]
    url = f"{base.rstrip('/')}/objects/{key}"
    part = cache.root / ".partial" / (key + ".part")
    download(url, part, Remote(item["bytes"]), key)
    target = cache.blob(item)
    target.parent.mkdir(parents=True, exist_ok=True)
    os.replace(part, target)


def pull(cache: Store, base: str, pin: str | None = None, progress=None) -> str:
    with writer_lock(cache.root):
        raw, items, fingerprint = _index(base, pin)
        for item in items:
            status = cache.status(item)
            if progress:
                progress(dict(item, state=status))
            if status != "current":
                _get_object(cache, base, item)
        # 拉取期间不混用两次发布的内容。被更新替换的索引留待用户重新检查。
        after, _, _ = _index(base, fingerprint)
        return cache.commit_index(after)
