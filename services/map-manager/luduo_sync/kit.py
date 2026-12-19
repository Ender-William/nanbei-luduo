"""发布端制备可移植 JS 运行包、npm 工件和仅需标准库的更新工具。"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .archive import files_under, regular, write_archive
from .impact import DISPLAY_DATA, DISPLAY_SOURCES, REGIONS, display_outputs
from .store import DIGEST, DataError, Store, validate_path

SDK = "nanbei-luduo-map-sdk"
READER = (
    "capabilities.mjs", "display.mjs", "feature-at.mjs", "fixture.mjs", "http-policy.mjs", "json-query.mjs",
    "mvt-layers.mjs", "package-catalog.mjs", "resource-response.mjs", "search-db.mjs",
    "search-order.mjs", "search-store.mjs", "server.mjs", "store.mjs", "tile-response.mjs",
)
UPDATER = (
    "__init__", "archive", "bundle", "cli", "deploy", "extracts", "feed", "http", "impact", "kit", "locking",
    "media", "portable", "providers", "publish", "rebuild", "sources", "static", "store",
)
DISPLAY = ("fonts.mjs", "sprite.mjs", "regions.mjs")
DEMO = ("index.html", "demo.css", "demo.js", "server.mjs", "package.json")
DISPLAY_FILES = (*DISPLAY, *DISPLAY_DATA)


def allows_file(kind: str, name: str) -> bool:
    """导出和安装共用的文件清单。每个资源包只允许写入它负责的文件。"""
    service = "services/map-data/"
    demo = "apps/demo/"
    if kind == "resources":
        return name.startswith(service) and name[len(service):] in (*DISPLAY_FILES, DISPLAY_SOURCES)
    if kind != "runtime":
        return False
    if name in {"start.mjs", "LICENSE"}:
        return True
    if name.startswith(service + "node_modules/"):
        return name.endswith((".js", ".mjs", ".cjs", ".json")) or Path(name).name.lower().startswith("license")
    if name.startswith(service):
        return name[len(service):] in (*READER, "package.json")
    sdk = demo + "node_modules/" + SDK + "/"
    if name.startswith(sdk):
        relative = name[len(sdk):]
        return (relative in {"README.md", "THIRD-PARTY-NOTICES.txt", "package.json", "LICENSE"}
                or (relative.startswith("dist/") and relative.endswith((".js", ".d.ts"))))
    return name.startswith(demo) and name[len(demo):] in DEMO


def _npm(folder: Path, *args) -> str:
    binary = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not binary:
        raise DataError("制作运行套件需要 Node.js 和 npm")
    result = subprocess.run([binary, *args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
                            cwd=folder, capture_output=True, text=True, encoding="utf8", errors="replace")
    if result.returncode:
        raise DataError("npm 离线打包失败，请先运行 npm ci --prefix services/map-data 和 npm run prepare:demo")
    return result.stdout


def _prepare(root: Path, temp: Path) -> Path:
    service = root / "services/map-data"
    for file in ("package.json", "package-lock.json"):
        shutil.copyfile(service / file, temp / file)
    _npm(temp, "ci", "--omit=dev")
    src = root / "packages/map-sdk"
    packed, = json.loads(_npm(src, "pack", "--json", "--pack-destination", str(temp)))
    path = temp / validate_path(packed["filename"])
    app = temp / "demo"
    app.mkdir()
    (app / "package.json").write_text('{"private":true}', encoding="utf8")
    _npm(app, "install", "--cache", str(temp / "empty-cache"), str(path))
    installed = app / "node_modules" / SDK
    for name in ("dist/index.js", "dist/types/index.d.ts", "LICENSE", "THIRD-PARTY-NOTICES.txt"):
        if not regular(installed / name) or (installed / name).read_bytes() != (src / name).read_bytes():
            raise DataError("SDK npm 包不完整，请先运行 npm run prepare:demo")
    for worker in ("search", "tile"):
        if not list((installed / "dist/assets").glob(f"{worker}-worker-*.js")):
            raise DataError("SDK npm 包缺少 Worker")
    return path


def _dependencies(temp: Path):
    lock = json.loads((temp / "package-lock.json").read_bytes())["packages"]
    for name, pkg in sorted(lock.items()):
        if not name or pkg.get("dev"):
            continue
        folder = temp / validate_path(name)
        if not name.startswith("node_modules/") or not regular(folder / "package.json"):
            raise DataError("缺少读取服务的运行依赖")
        for path in sorted(folder.rglob("*")):
            rel = path.relative_to(folder)
            if "node_modules" in rel.parts or not regular(path):
                continue
            if path.suffix in {".js", ".mjs", ".cjs", ".json"} or path.name.lower().startswith("license"):
                yield "services/map-data/" + path.relative_to(temp).as_posix(), path


def _runtime_files(root: Path, temp: Path):
    yield "LICENSE", root / "LICENSE"
    yield "start.mjs", root / "tools/offline/start.mjs"
    service = root / "services/map-data"
    for name in READER:
        yield "services/map-data/" + name, service / name
    yield "services/map-data/package.json", service / "package.json"
    yield from _dependencies(temp)
    for name in DEMO:
        yield "apps/demo/" + name, root / "apps/demo" / name
    installed = temp / "demo/node_modules" / SDK
    yield from files_under(installed, f"apps/demo/node_modules/{SDK}/")


def _display_record(path: Path):
    if regular(path.parent) or not regular(path) or path.stat().st_size > 4096:
        raise DataError("显示资源缺少来源记录或超出限制")
    obj = json.loads(path.read_bytes())
    if (not isinstance(obj, dict) or set(obj) != {"revision", "source_index_sha256", "source_files", "output_files"}
            or not isinstance(obj["source_files"], dict) or type(obj["revision"]) is not int
            or not DIGEST.fullmatch(str(obj["source_index_sha256"]))):
        raise DataError("显示资源缺少有效来源记录")
    for name, value in obj["source_files"].items():
        if not validate_path(name).startswith(("fonts/", "catalog/")) or not DIGEST.fullmatch(str(value)):
            raise DataError("显示资源来源文件无效")
    if any(row["state"] != "current" for row in display_outputs(path.parent, obj)):
        raise DataError("显示文件损坏或丢失，请重新生成显示资源")
    return obj["revision"]


def _display_files(root: Path, display: Path | None):
    if display:
        revision = _display_record(display / DISPLAY_SOURCES)
        yield "services/map-data/" + DISPLAY_SOURCES, display / DISPLAY_SOURCES
    for name in DISPLAY_FILES:
        relative = "services/map-data/" + name
        path = display / name if display and name not in DISPLAY else root / relative
        if name.endswith(".woff2"):
            _validate_font(path)
        if name == REGIONS:
            obj = json.loads(path.read_bytes())
            if not isinstance(obj.get("entries"), list) or not isinstance(obj.get("revision"), int):
                raise DataError("显示资源缺少有效区域目录")
            if display and obj["revision"] != revision:
                raise DataError("区域目录版本与清单不符")
        yield relative, path


def _validate_font(path: Path):
    with path.open("rb") as file:
        header = file.read(48)
    size = int.from_bytes(header[8:12], "big")
    tables = int.from_bytes(header[12:14], "big")
    if len(header) < 48 or header[:4] != b"wOF2" or not tables or size != path.stat().st_size:
        raise DataError("无效的 WOFF2 发布资源")


def _updater_files(root: Path, temp: Path):
    entry = temp / "__main__.py"
    entry.write_text("from luduo_sync.cli import main\nraise SystemExit(main())\n", encoding="utf8")
    yield "__main__.py", entry
    yield "LICENSE", root / "LICENSE"
    manager = root / "services/map-manager"
    for module in UPDATER:
        path = manager / "luduo_sync" / (module + ".py")
        yield path.relative_to(manager).as_posix(), path
    for name in ("__init__.py", "mapdata/__init__.py", "mapdata/client.py",
                 "mapdata/packages.py", "mapdata/revisions.py"):
        yield "luduo_manager/" + name, manager / "luduo_manager" / name


def build_kit(root: Path, cache: Store, *, display: Path | None = None) -> list[dict]:
    if not root:
        raise DataError("制作运行套件需要南北路多源码目录")
    with tempfile.TemporaryDirectory() as folder:
        temp = Path(folder)
        sdk = _prepare(root, temp)
        entries = [cache.put(sdk, f"sdk/{sdk.name}", "sdk")]
        for name, kind, files in [
            ("runtime/reader.zip", "runtime", _runtime_files(root, temp)),
            ("resources/display.zip", "resources", _display_files(root, display)),
            ("tool/luduo.pyz", "tool", _updater_files(root, temp)),
        ]:
            archive = temp / Path(name).name
            selected = list(files)
            if kind != "tool" and not all(allows_file(kind, path) for path, _ in selected):
                raise DataError("运行资源包含发布清单之外的文件")
            write_archive(archive, selected)
            entries.append(cache.put(archive, name, kind))
        return entries
