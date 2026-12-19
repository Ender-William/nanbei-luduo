"""将完整快照装入新目录，所有校验成功后才原子切换指针。"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import tempfile
import uuid
import zipfile
from pathlib import Path

from luduo_manager.mapdata import packages

from .archive import files_under, regular
from .kit import allows_file
from .locking import writer_lock
from .store import DIGEST, DataError, Store, atomic_write, canonical, decode_index, digest, validate_path

POINTER = "deployment.json"
RELEASES = "releases"
RELEASE_ID = re.compile("[a-f0-9]{32}")
APP_ZIPS = {"runtime/reader.zip": "runtime", "resources/display.zip": "resources"}
MAX_RUNTIME_BYTES = 512 * 1024**2
MAX_RUNTIME_FILES = 25000


def _install_app(path: Path, release: Path, item: dict):
    """软件和显示资源只能写入专有子树。安装期间不执行下载的程序。"""
    if APP_ZIPS.get(item["path"]) != item["kind"]:
        raise DataError("未知的运行资源")
    total = 0
    with zipfile.ZipFile(path) as archive:
        if not 0 < len(archive.infolist()) <= MAX_RUNTIME_FILES:
            raise DataError("运行资源数量无效")
        seen = set()
        for info in archive.infolist():
            name = validate_path(info.filename)
            total += info.file_size
            if total > MAX_RUNTIME_BYTES or name.lower() in seen or info.flag_bits & 1:
                raise DataError("运行资源过大、加密或重复")
            seen.add(name.lower())
            if not allows_file(item["kind"], name) or (info.external_attr >> 16) & 0o170000 not in (0, 0o100000):
                raise DataError("运行资源包含未允许的文件")
            target = release / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)


def _install_item(cache: Store, item: dict, release: Path):
    source = cache.blob(item)
    name, kind = item["path"], item["kind"]
    if kind == "map":
        region = item.get("region", "")
        if not packages.REGION_PATTERN.fullmatch(region) or name != f"maps/{region}.zip":
            raise DataError("地图区域与索引不一致")
        row = packages.import_zip(release / "mapdata", source, expected_region=region)
        if row["package_version"] != item.get("version"):
            raise DataError("地图版本与索引不一致")
    elif kind in {"runtime", "resources"}:
        _install_app(source, release, item)
    else:
        if kind == "source":
            name = "raw/" + name
        elif not name.startswith(kind + "/"):
            raise DataError("离线工具目标目录不合法")
        target = release / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as src, target.open("xb") as out:
            shutil.copyfileobj(src, out, length=1024**2)
        if digest(target) != item["sha256"]:
            raise DataError("离线文件复制后校验失败")


def _tree_hash(root: Path) -> str:
    checksum = hashlib.sha256()
    for name, path in files_under(root):
        checksum.update(canonical([name, digest(path)]))
    return checksum.hexdigest()


def _directory(target: Path, record: dict) -> Path:
    if not isinstance(record, dict) or not RELEASE_ID.fullmatch(str(record.get("folder"))):
        raise DataError("离线版本指针不合法")
    for field in ("sha256", "tree"):
        if not DIGEST.fullmatch(str(record.get(field))):
            raise DataError("离线版本缺少有效校验和")
    releases = target / RELEASES
    regular(releases)
    return releases / record["folder"]


def _verify(target: Path, record: dict) -> Path:
    folder = _directory(target, record)
    if _tree_hash(folder) != record["tree"]:
        raise DataError("已安装的离线文件发生变化")
    return folder


def _state(target: Path) -> dict:
    path = target / POINTER
    if not regular(path):
        return {}
    if path.stat().st_size > 4096:
        raise DataError("离线版本指针过大")
    obj = json.loads(path.read_bytes())
    if not isinstance(obj, dict) or "active" not in obj:
        raise DataError("离线部署指针不合法")
    _directory(target, obj["active"])
    return obj


def active(target: Path) -> Path:
    """离线检测已部署文件，返回可以挂载的版本目录。"""
    return _verify(target, _state(target).get("active"))


def status(target: Path, fingerprint: str) -> dict:
    """区分本地已下载和已部署的版本，主动复核运行目录完整性。"""
    record = _state(target).get("active")
    if not record:
        return {"state": "missing"}
    try:
        _verify(target, record)
        state = "current" if record["sha256"] == fingerprint else "update"
    except (DataError, FileNotFoundError):
        state = "corrupt"
    if _state(target).get("active") != record:
        raise DataError("检查期间部署已切换，请重试")
    return {"state": state, "sha256": record["sha256"]}


def _prepare(cache: Store, target: Path, items: list[dict], fingerprint: str) -> dict:
    record = {"folder": uuid.uuid4().hex, "sha256": fingerprint, "tree": "0" * 64}
    final = _directory(target, record)
    final.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=final.parent) as temp:
        staging = Path(temp) / "ready"
        staging.mkdir()
        for item in items:
            _install_item(cache, item, staging)
        record["tree"] = _tree_hash(staging)
        staging.rename(final)
    return record


def deploy(cache: Store, target: Path, pin: str | None = None) -> Path:
    """保留历史版本，可离线重复安装。坏包和中断均不会替换当前目录。"""
    target = target.resolve()
    if target == cache.root or cache.root in target.parents or target in cache.root.parents:
        raise DataError("离线部署和下载缓存需要独立目录")
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and fingerprint != pin:
        raise DataError("待部署清单 SHA-256 与指定值不符")
    items = cache.verify(decode_index(raw))
    with writer_lock(target):
        state = _state(target)
        previous = state.get("active")
        if previous:
            try:
                folder = _verify(target, previous)
                if previous["sha256"] == fingerprint:
                    return folder
            except (DataError, FileNotFoundError):
                previous = state.get("previous")
        current = _prepare(cache, target, items, fingerprint)
        atomic_write(target / POINTER, canonical({"active": current, "previous": previous}))
        return _directory(target, current)


def rollback(target: Path) -> Path:
    with writer_lock(target):
        state = _state(target)
        if not state.get("previous"):
            raise DataError("没有可以回退的离线版本")
        folder = _verify(target, state["previous"])
        atomic_write(target / POINTER, canonical({"active": state["previous"], "previous": state["active"]}))
        return folder
