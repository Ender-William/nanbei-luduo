"""仅打包明确允许的文件，以固定元数据生成可重复的 ZIP。"""
from __future__ import annotations

import os
import shutil
import zipfile
from pathlib import Path

from .store import DataError, linked, validate_path


def regular(path: Path) -> bool:
    if linked(path):
        raise DataError("导出目录禁止符号链接和重解析点")
    return path.is_file()


def files_under(root: Path, prefix: str = ""):
    if regular(root) or not root.is_dir():
        raise DataError("缺少要导出的文件目录")
    for child in sorted(root.iterdir()):
        name = prefix + child.name
        if regular(child):
            yield validate_path(name), child
        elif child.is_dir():
            yield from files_under(child, name + "/")
        else:
            raise DataError("不支持非常规文件")


def write_archive(archive: Path, files):
    seen = set()
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as bundle:
        for name, path in files:
            if validate_path(name).lower() in seen or not regular(path):
                raise DataError("导出文件重复或不可读取")
            seen.add(name.lower())
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            # 分发对象通常已经是 ZIP、PBF 或压缩高程文件，直接封装便于在小型主机导出。
            info.compress_type = zipfile.ZIP_STORED if name.startswith("objects/") else zipfile.ZIP_DEFLATED
            info.file_size = path.stat().st_size
            with path.open("rb") as source, bundle.open(info, "w") as output:
                shutil.copyfileobj(source, output, length=1024**2)
                if source.tell() != os.fstat(source.fileno()).st_size:
                    raise DataError("导出内容长度变化")
    if not seen:
        raise DataError("导出目录为空")
