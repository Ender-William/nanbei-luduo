"""只读 ZIP 作为安装介质。由本机的校验代码读取，不执行介质附带的安装脚本。"""
from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
import zipfile
from pathlib import Path

from .deploy import deploy
from .feed import compare
from .locking import writer_lock
from .store import DIGEST, INDEX, MAX_INDEX_BYTES, DataError, Store, decode_index, digest


def _index(archive):
    try:
        info = archive.getinfo(INDEX)
    except KeyError as exc:
        raise DataError("离线介质未包含数据清单") from exc
    if info.file_size > MAX_INDEX_BYTES:
        raise DataError("离线清单过大")
    raw = archive.read(info)
    items = decode_index(raw)
    files = {"objects/" + item["sha256"]: item for item in items}
    names = archive.namelist()
    allowed = {INDEX, "README.txt", "luduo.pyz", *files}
    if len(names) != len(set(names)) or set(names) - allowed or set(files) - set(names):
        raise DataError("介质文件与清单不一致")
    for name, item in files.items():
        info = archive.getinfo(name)
        if info.file_size != item["bytes"] or info.flag_bits & 1:
            raise DataError("介质文件大小错误或已加密")
    return raw, files


def _copy_object(archive, name: str, item: dict, cache: Store):
    info = archive.getinfo(name)
    if cache.status(item) == "current":
        return
    target = cache.blob(item)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        staged = Path(folder) / "pending"
        with archive.open(info) as source, staged.open("xb") as output:
            shutil.copyfileobj(source, output, length=1024**2)
        if digest(staged) != item["sha256"]:
            raise DataError("介质中的对象 SHA-256 不符")
        os.replace(staged, target)


def _verify_archive(stream, pin: str):
    if not DIGEST.fullmatch(pin) or hashlib.file_digest(stream, "sha256").hexdigest() != pin:
        raise DataError("请从可信渠道核对并指定整份 ZIP 的 SHA-256")
    stream.seek(0)


def check_bundle(path: Path, pin: str, cache: Store) -> dict:
    """只读预检介质摘要、内容表和已有缓存。实际导入再核对每个对象的摘要。"""
    with path.open("rb") as stream:
        _verify_archive(stream, pin)
        with zipfile.ZipFile(stream) as archive:
            raw, _ = _index(archive)
    return compare(cache, decode_index(raw), hashlib.sha256(raw).hexdigest())


def import_bundle(path: Path, pin: str, cache: Store) -> str:
    """直接导入已固定的 ZIP，只落盘当前索引引用且缺失的对象。"""
    with path.open("rb") as stream:
        _verify_archive(stream, pin)
        with zipfile.ZipFile(stream) as archive, writer_lock(cache.root):
            raw, files = _index(archive)
            for name, item in files.items():
                _copy_object(archive, name, item, cache)
            return cache.commit_index(raw)


def install(path: Path, pin: str, target: Path) -> Path:
    if not DIGEST.fullmatch(pin):
        raise DataError("请提供整份 ZIP 的 SHA-256")
    # 先在工作卷创建临时缓存，完成后才公布可运行目录。
    with tempfile.TemporaryDirectory(dir=target if target.is_dir() else target.parent) as tmp:
        cache = Store(Path(tmp))
        fingerprint = import_bundle(path, pin, cache)
        return deploy(cache, target / "installed", fingerprint)


def main():
    try:
        path = Path(os.getenv("MAP_BUNDLE", "/media/luduo.zip"))
        pin = os.getenv("MAP_BUNDLE_SHA256", "")
        folder = install(path, pin, Path("/work"))
        startup = folder / "start.mjs"
        if not startup.is_file() or not (folder / "mapdata").is_dir():
            raise DataError("运行镜像需要发布时带 --kit 的成品 ZIP")
        os.execvp("node", ["node", str(startup), "--api-only"])
    except (ValueError, OSError, zipfile.BadZipFile) as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
