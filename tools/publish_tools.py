"""为已构建的 Windows 便携包与 Linux 镜像创建独立的只读分发仓库。"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "services/map-manager"))

from luduo_sync.archive import regular, write_archive
from luduo_sync.locking import writer_lock
from luduo_sync.store import DIGEST, DataError, Store, digest

PLATFORM = "linux/amd64"
COMPOSE = ("compose.yml", "compose.builder.yml", "compose.display.yml", "compose.bundle.yml", "forward.mjs")
IMAGES = {"READER": "read", "MANAGER": "manager", "BUILDER": "builder", "OFFLINE": "offline"}
README = """南北路多 · Linux amd64 离线容器

先独立核对全部介质摘要，再执行 docker image load -i luduo-linux-amd64.tar。
使用 docker image inspect --platform linux/amd64 核对导入的读取、管理、制图和离线镜像 ID。
解压本目录，使用 images.env 指定已导入的本地镜像。默认只在本机开放 8081 端口。
如果持有完整的 --kit ZIP，设置 MAP_BUNDLE_ZIP 为其绝对路径、MAP_BUNDLE_SHA256 为整包校验值。
docker compose --env-file images.env -f compose.bundle.yml up -d --pull never --wait

如果已部署地图目录，将 MAP_DATA_DIR 设为其绝对路径。
docker compose --env-file images.env -f compose.yml up -d --pull never --wait

两种方式任选其一。健康检查为 http://127.0.0.1:8081/readyz。
启用管理服务或构建服务前请阅读仓库内 docs/04-offline-data.md，单独准备管理令牌和工作卷。
"""


def _docker(*args):
    result = subprocess.run(["docker", "image", *args], capture_output=True, text=True, encoding="utf8",
                            errors="replace", check=False)
    if result.returncode:
        raise DataError("本地镜像检查或导出失败，请检查镜像标签、平台和 Docker 服务")
    return result.stdout


def _inspect(tags):
    rows = json.loads(_docker("inspect", "--platform", PLATFORM, *tags))
    if len(rows) != len(IMAGES) or any((r["Os"], r["Architecture"]) != ("linux", "amd64") for r in rows):
        raise DataError("只支持 Linux amd64 的完整镜像集合")
    return [r["Id"] for r in rows]


def _compose(temp: Path, names: dict):
    env = "".join(f"MAP_{key}_IMAGE={name}\n" for key, name in names.items())
    (temp / "images.env").write_bytes(env.encode())
    (temp / "README.txt").write_bytes(README.encode("utf-8-sig"))
    files = [(name, ROOT / "tools/offline" / name) for name in COMPOSE]
    files.extend((name, temp / name) for name in ("images.env", "README.txt"))
    path = temp / "compose.zip"
    write_archive(path, files)
    return path


def _containers(cache: Store, tag: str, temp: Path):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}", tag):
        raise DataError("镜像标签不合法")
    names = {k: f"nanbei-luduo-{v}:{tag}" for k, v in IMAGES.items()}
    before = _inspect(names.values())
    archive = temp / "images.tar"
    _docker("save", "--platform", PLATFORM, "--output", str(archive), *names.values())
    if _inspect(names.values()) != before:
        raise DataError("镜像在导出期间已改变，请重试")
    yield cache.put(archive, "tool/luduo-linux-amd64.tar", "tool", version=tag, images=",".join(before))
    yield cache.put(_compose(temp, names), "tool/luduo-compose.zip", "tool", version=tag)


def _windows(cache: Store, archive: Path, checksum: str):
    if not regular(archive) or not DIGEST.fullmatch(checksum) or digest(archive) != checksum:
        raise DataError("Windows 便携包与指定摘要不匹配")
    with zipfile.ZipFile(archive) as bundle:
        required = {"luduo/start.cmd", "luduo/api.cmd", "luduo/node.exe", "luduo/NODE-LICENSE.txt"}
        if required - set(bundle.namelist()):
            raise DataError("Windows 便携包不完整")
    item = cache.put(archive, "tool/luduo-windows-x64.zip", "tool")
    if item["sha256"] != checksum:
        raise DataError("便携包在发布期间发生变化")
    return item


def publish(cache: Store, windows: Path | None = None, checksum: str = "", tag: str | None = None):
    if not (windows or tag) or (checksum and not windows):
        raise DataError("请明确指定要发布的 Windows 便携包或本地镜像标签")
    with writer_lock(cache.root), tempfile.TemporaryDirectory(dir=cache.root) as folder:
        if any(i["kind"] != "tool" for i in cache.entries(optional=True)):
            raise DataError("请使用独立工具仓库，避免替换原料或地图")
        entries = [_windows(cache, windows, checksum)] if windows else []
        if tag:
            entries.extend(_containers(cache, tag, Path(folder)))
        return cache.commit(entries)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--windows", type=Path, help="由 offline.py windows 制作的便携 ZIP")
    parser.add_argument("--sha256", default="", help="便携 ZIP 的 SHA-256")
    parser.add_argument("--tag", help="四个本地 Linux 镜像的共同标签，指定后才会调用 Docker")
    args = parser.parse_args()
    try:
        pin = publish(Store(args.cache), args.windows, args.sha256, args.tag)
        print(json.dumps({"sha256": pin}))
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
