"""给移动存储或浏览器直链准备单个 ZIP，清单更新后旧整包不再对外提供。"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from pathlib import Path

from .archive import regular, write_archive
from .locking import writer_lock
from .store import DIGEST, INDEX, DataError, Store, atomic_write, canonical, decode_index, digest


def _instructions(pin: str, has_tool: bool, runnable: bool) -> str:
    tool = "luduo.pyz" if has_tool else "<仓库路径>/tools/offline.py"
    note = "解压后在本目录执行。先从可信发布渠道独立核对整包和更新工具摘要。"
    execute = "目录内可运行 node start.mjs 或 node start.mjs --api-only。"
    return f"""南北路多离线数据

{note}
同步和安装需要 Python 3.11 或更高版本，不需要 pip 安装依赖。

python {tool} verify --cache . --pin {pin}
python {tool} deploy --cache . --target ../luduo-data --pin {pin}
python {tool} active --target ../luduo-data

active 会输出当前可挂载的版本目录。{execute if runnable else "请按所附数据类型使用该目录。"}
{"地图服务和 Demo 运行需要预装 Node.js 24.12 或更高版本。" if runnable else ""}
升级后请把已有进程重新指向新版本并重启。旧版本保留，可以离线回退。

python {tool} rollback --target ../luduo-data

保留地图包 manifest 中的来源和署名。软件与数据各自遵循所附许可。
"""


def _files(cache: Store, items, temp: Path, raw: bytes, pin: str):
    (temp / INDEX).write_bytes(raw)
    yield INDEX, temp / INDEX
    tool = next((i for i in items if i["kind"] == "tool" and i["path"] == "tool/luduo.pyz"), None)
    if tool:
        yield "luduo.pyz", cache.blob(tool)
    text = _instructions(pin, bool(tool), any(i["kind"] == "runtime" for i in items))
    (temp / "README.txt").write_bytes(text.encode("utf-8-sig"))
    yield "README.txt", temp / "README.txt"
    for value in sorted({item["sha256"]: item for item in items}.values(), key=lambda i: i["sha256"]):
        yield "objects/" + value["sha256"], cache.blob(value)


def bundle(cache: Store) -> dict:
    with writer_lock(cache.root):
        raw = cache.read_index()
        pin = hashlib.sha256(raw).hexdigest()
        items = cache.verify(decode_index(raw))
        folder = cache.root / ".bundles"
        regular(folder)
        folder.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            archive = Path(tmp) / "complete.zip"
            write_archive(archive, _files(cache, items, Path(tmp), raw, pin))
            checksum = digest(archive)
            path = folder / f"{pin}.zip"
            record = {"index_sha256": pin, "sha256": checksum, "bytes": archive.stat().st_size}
            os.replace(archive, path)
            atomic_write(path.with_suffix(".json"), canonical(record))
            return dict(record, path=str(path))


def find_bundle(cache: Store, raw: bytes):
    pin = hashlib.sha256(raw).hexdigest()
    folder = cache.root / ".bundles"
    regular(folder)
    archive = folder / f"{pin}.zip"
    descriptor = archive.with_suffix(".json")
    if not regular(archive) or not regular(descriptor):
        return None, None
    if descriptor.stat().st_size > 1024:
        raise DataError("整包描述无效")
    try:
        info = json.loads(descriptor.read_bytes())
        if (info["index_sha256"] != pin or not DIGEST.fullmatch(info["sha256"])
                or archive.stat().st_size != info["bytes"]):
            raise DataError("整包与索引不一致")
    except (KeyError, TypeError, ValueError) as error:
        raise DataError("整包描述无效") from error
    kinds = {item["kind"] for item in decode_index(raw)}
    label = "kit" if "runtime" in kinds else "maps" if "map" in kinds else "sources"
    return archive.open("rb"), dict(info, path=f"nanbei-luduo-{label}-{pin[:12]}.zip")
