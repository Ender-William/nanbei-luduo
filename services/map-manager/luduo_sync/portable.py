"""发布机把完整运行套件和固定摘要的 Windows Node 组合成可解压运行的目录。"""
from __future__ import annotations

import hashlib
import re
import shutil
import tempfile
import zipfile
from pathlib import Path

from .archive import files_under, write_archive
from .deploy import deploy
from .providers import Source
from .store import DataError, Store, decode_index, digest, publish_new_file

NODE_ARCHIVE = re.compile(r"https://nodejs.org/dist/(v[0-9.]+)/(?P<root>node-\1-win-x64)\.zip")
KIT_KINDS = {"map", "runtime", "resources", "sdk", "tool"}
REQUIRED = {"start.mjs", "LICENSE", "services/map-data/server.mjs", "services/map-data/fonts.mjs",
            "apps/demo/index.html", "apps/demo/node_modules/nanbei-luduo-map-sdk/dist/index.js"}
MAX_NODE_FILE = 200 * 1024**2


def _install_node(store: Store, source: Source, folder: Path):
    match = NODE_ARCHIVE.fullmatch(source.url)
    if not match or not source.sha256 or source.path != "node.zip":
        raise DataError("请使用已固定 SHA-256 的 Windows x64 Node 发行包")
    items = store.verify()
    if (len(items) != 1 or items[0]["path"] != source.path or items[0]["kind"] != "source"
            or items[0]["sha256"] != source.sha256):
        raise DataError("Windows 工具仓库与本地受信任的清单不符")
    with store.blob(items[0]).open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != source.sha256:
            raise DataError("Node 文件校验失败")
        with zipfile.ZipFile(file) as archive:
            for key, dest in (("node.exe", "node.exe"), ("LICENSE", "NODE-LICENSE.txt")):
                selected = [i for i in archive.infolist() if i.filename == match["root"] + "/" + key]
                if len(selected) != 1 or not 0 < selected[0].file_size < MAX_NODE_FILE:
                    raise DataError("Node 运行文件或许可证缺失")
                with archive.open(selected[0]) as src, (folder / dest).open("xb") as out:
                    shutil.copyfileobj(src, out)
    return match[1]


def _launcher(api: bool) -> bytes:
    suffix = " --api-only" if api else ""
    port = 'if not defined MAP_DATA_PORT set "MAP_DATA_PORT=8081"' if api else 'if not defined PORT set "PORT=0"'
    lines = [
        "@echo off", "setlocal", 'set "NODE_OPTIONS="', 'set "NODE_PATH="', port,
        'set "MAP_DATA_HOST=127.0.0.1"', '"%~dp0node.exe" "%~dp0start.mjs"' + suffix, "exit /b %errorlevel%",
    ]
    return ("\r\n".join(lines) + "\r\n").encode("ascii")


def _prepare(folder: Path, pin: str, node: Store, source: Source):
    if any(not (folder / name).is_file() for name in REQUIRED):
        raise DataError("离线套件缺少运行服务、字体、SDK 或许可证")
    version = _install_node(node, source, folder)
    for name in ("start", "api"):
        (folder / f"{name}.cmd").write_bytes(_launcher(name == "api"))
    text = f"""南北路多 · Windows x64 只读地图组件

请先核验整包的 SHA-256，完整解压后运行 start.cmd，在浏览器打开控制台打印的 Demo 地址。
只接入读取服务可运行 api.cmd，默认地址为 http://127.0.0.1:8081/v1。
两种方式均只监听本机，按 Ctrl+C 停止。可用 PORT 或 MAP_DATA_PORT 指定端口。
可用 sdk 目录中的 tgz 离线安装前端 SDK。更新时将新版本解压到另一个空目录，保留旧目录供回退。

本次成品索引 SHA-256 为 {pin}
Node.js {version} x64 来源为 {source.url}
Node.js 压缩包 SHA-256 为 {source.sha256}
软件许可见 LICENSE、NODE-LICENSE.txt 及依赖包内的声明。
地图来源和署名见各区域 manifest.json，接入业务页面请保留相应署名。
"""
    (folder / "README.txt").write_bytes(text.encode("utf-8-sig"))


def _validate_kit(store: Store, pin: str):
    raw = store.read_index()
    if hashlib.sha256(raw).hexdigest() != pin:
        raise DataError("成品仓库与指定 SHA-256 不符")
    items = decode_index(raw)
    if {i["kind"] for i in items} != KIT_KINDS:
        raise DataError("请提供仅包含地图及 --kit 的成品仓库")
    for item in items:
        if item["kind"] == "tool" and item["path"] != "tool/luduo.pyz":
            raise DataError("不支持该离线工具")
        if item["kind"] == "sdk" and not re.fullmatch(r"sdk/nanbei-luduo-map-sdk-[\w.+-]+\.tgz", item["path"]):
            raise DataError("不支持该 SDK 文件")


def windows(kit: Store, pin: str, node: Store, source: Source, out: Path) -> dict:
    _validate_kit(kit, pin)
    if out.suffix.lower() != ".zip" or out.exists() or out.is_symlink():
        raise DataError("输出必须为新的 .zip 文件")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as temp:
        folder = deploy(kit, Path(temp) / "deployment", pin)
        _prepare(folder, pin, node, source)
        archive = Path(temp) / "complete.zip"
        write_archive(archive, files_under(folder, "luduo/"))
        checksum = digest(archive)
        publish_new_file(archive, out)
        return {"path": str(out), "sha256": checksum, "bytes": out.stat().st_size, "index_sha256": pin}
