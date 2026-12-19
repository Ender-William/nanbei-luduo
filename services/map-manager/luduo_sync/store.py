"""只写入校验通过的对象，整个数据集由一份原子更新的索引标识。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path

FORMAT = "nanbei-luduo-data-v1"
INDEX = "index.json"
MAX_INDEX_BYTES = 8 * 1024**2
MAX_ITEMS = 20000
MAX_OBJECT_BYTES = 256 * 1024**3
KINDS = {"map", "source", "resources", "sdk", "runtime", "tool"}
DIGEST = re.compile(r"[0-9a-f]{64}")
_COMPONENT = re.compile(r"[A-Za-z0-9_@+-][A-Za-z0-9_@+.-]{0,127}")
_DEVICE = re.compile(r"(?:con|aux|nul|prn|com[0-9]|lpt[0-9])(?:\..*)?", re.I)


class DataError(ValueError):
    """可向运维人员展示的数据校验或传输错误。"""


def linked(path: Path) -> bool:
    """无须 Python 3.12 的 is_junction，也能拒绝 Windows 的重解析点。"""
    if path.is_symlink():
        return True
    try:
        info = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return False
    flags = getattr(info, "st_file_attributes", 0)
    return stat.S_ISLNK(info.st_mode) or bool(flags & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def validate_path(name: str) -> str:
    if not isinstance(name, str) or len(name) > 384:
        raise DataError("非法数据文件名")
    for part in name.split("/"):
        if not _COMPONENT.fullmatch(part) or _DEVICE.fullmatch(part) or part.endswith("."):
            raise DataError("数据文件名必须是跨平台安全的相对路径")
    return name


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def canonical(data) -> bytes:
    return (json.dumps(data, sort_keys=True, separators=(",", ":"),
                       ensure_ascii=False, allow_nan=False) + "\n").encode()


def publish_new_file(staged: Path, target: Path) -> None:
    """在同一文件系统内发布，目标文件已存在时保持不变。"""
    if os.name == "nt":
        staged.rename(target)
    else:
        os.link(staged, target)
        staged.unlink()


def atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        staged = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        except OSError:
            tmp.close()
            staged.unlink(missing_ok=True)
            raise
    try:
        os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise DataError("索引字段重复")
    return result


def _validate_entry(item: dict) -> str:
    if not isinstance(item, dict) or not isinstance(item.get("sha256"), str):
        raise DataError("索引条目缺少 SHA-256")
    if not DIGEST.fullmatch(item["sha256"]) or item.get("kind") not in KINDS:
        raise DataError("校验和或条目类型无效")
    if type(item.get("bytes")) is not int or not 0 < item["bytes"] <= MAX_OBJECT_BYTES:
        raise DataError("数据大小无效")
    if any(not isinstance(value, str) or len(value) > 2048
           or any(ord(c) < 32 or ord(c) == 127 for c in value)
           for key, value in item.items() if key != "bytes"):
        raise DataError("索引描述字段无效")
    return validate_path(item.get("path")).lower()


def decode_index(raw: bytes) -> list[dict]:
    if len(raw) > MAX_INDEX_BYTES:
        raise DataError("索引过大")
    try:
        obj = json.loads(raw.decode("utf8"), object_pairs_hook=_unique)
        if not isinstance(obj, dict) or obj.get("format") != FORMAT:
            raise DataError("数据索引版本不受支持")
        items = obj.get("items")
        if not isinstance(items, list) or not 0 < len(items) <= MAX_ITEMS:
            raise DataError("数据索引条目数量无效")
        paths = {_validate_entry(item) for item in items}
        sizes = {}
        for item in items:
            if sizes.setdefault(item["sha256"], item["bytes"]) != item["bytes"]:
                raise DataError("索引中同一对象的文件大小不一致")
        if len(paths) != len(items):
            raise DataError("数据路径重复")
        if any(str(p).replace("\\", "/") in paths for path in paths for p in Path(path).parents):
            raise DataError("数据路径与目录冲突")
        return items
    except (UnicodeError, json.JSONDecodeError, TypeError, RecursionError) as error:
        raise DataError("无法解析数据索引") from error


class Store:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()

    def entries(self, *, optional=False) -> list[dict]:
        index = self.root / INDEX
        if optional and not index.exists():
            return []
        return decode_index(self.read_index())

    def read_index(self) -> bytes:
        index = self.root / INDEX
        if linked(index) or not index.is_file():
            raise DataError("找不到可读取的数据索引")
        with index.open("rb") as source:
            return source.read(MAX_INDEX_BYTES + 1)

    def blob(self, entry: dict) -> Path:
        _validate_entry(entry)
        path = self.root / "objects" / entry["sha256"]
        if linked(path.parent) or linked(path):
            raise DataError("对象目录不允许符号链接")
        return path

    def status(self, item: dict) -> str:
        path = self.blob(item)
        if not path.is_file():
            return "missing"
        if path.stat().st_size != item["bytes"] or digest(path) != item["sha256"]:
            return "corrupt"
        return "current"

    def verify(self, entries: list[dict] | None = None) -> list[dict]:
        items = self.entries() if entries is None else entries
        seen = set()
        for item in items:
            identity = (item["sha256"], item["bytes"])
            if identity not in seen and self.status(item) != "current":
                raise DataError(f"对象缺失或 SHA-256 不符 {item['path']}")
            seen.add(identity)
        return items

    def put(self, path: Path, name: str, kind: str, **metadata) -> dict:
        entry = dict(metadata, path=validate_path(name), kind=kind,
                     bytes=path.stat().st_size, sha256=digest(path))
        target = self.blob(entry)
        if self.status(entry) != "current":
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target.parent) as folder:
                staged = Path(folder) / "pending"
                shutil.copyfile(path, staged)
                if digest(staged) != entry["sha256"]:
                    raise DataError("源数据在写入时已变化")
                os.replace(staged, target)
        return entry

    def commit(self, entries: list[dict]) -> str:
        raw = canonical({"format": FORMAT, "items": sorted(entries, key=lambda i: i["path"])})
        return self.commit_index(raw)

    def commit_index(self, raw: bytes) -> str:
        self.verify(decode_index(raw))
        atomic_write(self.root / INDEX, raw)
        return hashlib.sha256(raw).hexdigest()
