"""仅对比实际使用的原料。所有依赖均在本地索引内查找，不使用 manifest 提供的地址。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .archive import regular
from .publish import map_directories
from .store import DIGEST, MAX_INDEX_BYTES, DataError, Store, decode_index, digest, validate_path

DISPLAY_SOURCES = "display-sources.json"
REGIONS = "catalog/organic-maps-regions.json"
FONTS = ("APACHE-2.0.txt", "FONT-NOTICES.md", "OFL.txt", "organic-roboto-medium.woff2",
         "organic-droidsans-fallback.woff2", "noto-sans-latin-600.woff2", "noto-sans-sc-600.woff2")
DISPLAY_DATA = (REGIONS, *("assets/" + name for name in FONTS))
MAX_DISPLAY_BYTES = 32 * 1024**2


def display_outputs(root: Path, record: dict) -> list[dict]:
    if "output_files" not in record:
        return []  # 旧版来源记录只有输入摘要。
    expected = record["output_files"]
    if not isinstance(expected, dict) or set(expected) != set(DISPLAY_DATA):
        raise DataError("显示文件清单不完整")
    for folder in (root, root / "catalog", root / "assets"):
        if regular(folder):
            raise DataError("显示资源目录不能是普通文件")
    rows = []
    for name in DISPLAY_DATA:
        old = expected[name]
        if not isinstance(old, str) or not DIGEST.fullmatch(old):
            raise DataError("显示文件 SHA-256 无效")
        path = root / name
        if not regular(path):
            state = "missing"
        else:
            valid = path.stat().st_size <= MAX_DISPLAY_BYTES and digest(path) == old
            state = "current" if valid else "corrupt"
        rows.append({"path": name, "state": state, "sha256": old})
    return rows


def _manifest(file: Path) -> dict:
    if not regular(file):
        return {}
    if file.stat().st_size > MAX_INDEX_BYTES:
        raise DataError("制品来源记录过大")
    try:
        obj = json.loads(file.read_bytes())
    except (ValueError, RecursionError) as error:
        raise DataError("制品来源记录损坏") from error
    if not isinstance(obj, dict):
        raise DataError("制品来源格式错误")
    return obj


def _dependencies(record: dict, sources: dict, status) -> list[dict]:
    used = record.get("source_files", {})
    if not isinstance(used, dict):
        raise DataError("制品依赖表无效")
    rows = []
    for path, old in sorted(used.items()):
        item = sources.get(validate_path(path))
        if not isinstance(old, str) or not DIGEST.fullmatch(old):
            raise DataError("制品依赖 SHA-256 无效")
        state = status(path) if item else "missing"
        new = item["sha256"] if item else None
        if state == "current" and old != new:
            state = "update"
        rows.append(dict(path=path, state=state, used=old, available=new))
    return rows


def _item(name: str, record: dict, sources: dict, status) -> dict:
    details = _dependencies(record, sources, status)
    states = {row["state"] for row in details}
    if not details:
        state = "untracked"
    elif states & {"missing", "corrupt"}:
        state = "blocked"
    else:
        state = "rebuild" if "update" in states else "current"
    return {"path": name, "version": str(record.get("package_version", record.get("revision", ""))),
            "state": state, "dependencies": details}


def report(cache: Store, maps: Path | None = None, display: Path | None = None, pin: str | None = None) -> dict:
    if not maps and not display:
        raise DataError("至少指定一个地图目录或显示资源目录")
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and fingerprint != pin:
        raise DataError("原料索引与指定 SHA-256 不符")
    sources = {item["path"]: item for item in decode_index(raw) if item["kind"] == "source"}
    if not sources:
        raise DataError("请提供包含制图原料的缓存")
    verified = {}

    def status(path):
        if path not in verified:
            verified[path] = cache.status(sources[path])
        return verified[path]

    rows = []
    if maps:
        paths = map_directories(maps, allow_empty=True)
        for code, base in paths.items():
            record = _manifest(base / "manifest.json")
            rows.append(_item(f"maps/{code}.zip", record, sources, status))
        if paths != map_directories(maps, allow_empty=True):
            raise DataError("检查时活动地图已切换，请重试")
    if display:
        if regular(display) or not display.is_dir():
            raise DataError("显示资源目录不存在")
        record = _manifest(display / DISPLAY_SOURCES)
        item = _item("resources/display.zip", record, sources, status)
        item["outputs"] = display_outputs(display, record)
        if item["state"] == "current" and any(row["state"] != "current" for row in item["outputs"]):
            item["state"] = "rebuild"
        rows.append(item)
    if cache.read_index() != raw:
        raise DataError("检查时原料已更新，请重试")
    return {"sha256": fingerprint, "items": rows}
