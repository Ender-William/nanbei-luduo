"""在本机工具链中按固定快照重建底图、地址索引、路线与可选 DEM。"""
from __future__ import annotations

import hashlib
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

from luduo_manager.mapdata.packages import validate_directory

from .providers import parse_plan
from .store import DataError, Store, atomic_write, canonical, decode_index, validate_path

REFERENCE = {
    "--water-polygons": "sources/water-polygons-split-3857.zip",
    "--natural-earth": "sources/natural_earth_vector.sqlite.zip",
    "--lake-centerlines": "sources/lake_centerline.shp.zip",
}


@dataclass(frozen=True)
class Build:
    code: str
    name: str
    version: str
    out: Path
    service: Path
    planetiler: Path
    bounds: str = ""
    max_zoom: int = 14
    terrain_attribution: str = ""
    compact: bool = False
    node: str = "node"
    python: str = sys.executable
    java_home: Path | None = None
    source_code: str = ""
    terrain_floor: float | None = None


def _required(build: Build):
    source = build.source_code or build.code
    for field in [build.code, source]:
        if not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}", validate_path(field)):
            raise DataError("区域标识无效")
    if not build.name.strip() or not build.version.strip() or not 0 <= build.max_zoom <= 16:
        raise DataError("地图名称、版本或层级无效")
    if build.terrain_floor is not None and (not build.terrain_attribution or not math.isfinite(build.terrain_floor)):
        raise DataError("高程下界必须是有限值并附带地形署名")
    rows = {"--osm": f"osm/{source}.osm.pbf", **REFERENCE}
    if build.bounds or build.terrain_attribution:
        area = list(map(float, build.bounds.split(",")))
        if len(area) != 4 or not (-180 <= area[0] < area[2] <= 180 and -85 <= area[1] < area[3] <= 85):
            raise DataError("地形或底图需要合法的经纬度边界")
        if build.terrain_attribution:
            grids = parse_plan({"terrain": {"bounds": [area]}})
            rows.update({item.path: item.path for item in grids})
    return rows


def inputs(cache: Store, build: Build, pin: str | None = None) -> tuple[str, dict]:
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and pin != fingerprint:
        raise DataError("制图原料已变化，与指定 SHA-256 不符")
    sources = {i["path"]: i for i in decode_index(raw) if i["kind"] == "source"}
    items = {}
    for key, name in _required(build).items():
        item = sources.get(name)
        if item is None:
            raise DataError(f"缺少离线原料 {name}")
        items[key] = item
    return fingerprint, items


def _materialize(cache: Store, build: Build, work: Path, items: dict) -> dict:
    result = {}
    for key, name in _required(build).items():
        source = cache.blob(items[key])
        target = work / name
        target.parent.mkdir(parents=True, exist_ok=True)
        # 临时链接只用于向只读工具提供扩展名，不进入产物。
        # Linux 容器将原料只读挂载到另一卷，使用软链接避免复制数 GB 的全球参考数据。
        try:
            os.link(source, target)
        except OSError:
            if os.name == "posix":
                target.symlink_to(source)
            else:
                shutil.copyfile(source, target)
        result[key] = str(target)
    return result


def _run(build: Build, script: str, *args):
    tool = build.service / "tools" / script
    binary = build.python if script.endswith(".py") else build.node
    env = dict(os.environ, MAP_BUILD_PYTHON=build.python, PYTHONUTF8="1")
    if build.java_home:
        env["JAVA_HOME"] = str(build.java_home)
        env["PATH"] = str(build.java_home / "bin") + os.pathsep + env.get("PATH", "")
    try:
        subprocess.run([binary, str(tool), *map(str, args)], check=True, env=env, stdout=sys.stderr)
    except subprocess.CalledProcessError as exc:
        raise DataError(f"{script} 执行失败，退出码 {exc.returncode}") from exc


def _base(build: Build, work: Path, paths: dict):
    options = [item for pair in paths.items() if pair[0].startswith("--") for item in pair]
    if build.bounds:
        options.extend(["--bounds", build.bounds])
    scratch = os.environ.get("MAP_BUILD_SCRATCH") or work
    with tempfile.TemporaryDirectory(dir=scratch, prefix=".planetiler-") as temp:
        _run(build, "build-package.mjs", "--no-download", "--region-code", build.code,
             "--region-name", build.name, "--maxzoom", build.max_zoom, "--planetiler", build.planetiler,
             "--work", temp, "--out", work / "base", "--version", build.version + "-base", *options)


def _enhance(build: Build, work: Path, paths: dict):
    routes = work / "routes.geojsonl"
    _run(build, "extract_routes.py", "--osm", paths["--osm"], "--out", routes, "--allow-empty")
    options = ["--routes", str(routes)] if routes.exists() else []
    if build.terrain_attribution:
        floor = ["--floor", build.terrain_floor] if build.terrain_floor is not None else []
        _run(build, "build_dem.py", "--hgt-dir", work / "terrain", "--out", work / "dem",
             "--bounds=" + build.bounds, "--min-zoom", min(build.max_zoom, 10), "--max-zoom", build.max_zoom, *floor)
        options.extend(["--terrain-dir", str(work / "dem"), "--terrain-attribution", build.terrain_attribution])
    if build.compact:
        options.append("--compact-overviews")
    _run(build, "derive-package.mjs", "--input", work / "base", "--out", work / "complete",
         "--version", build.version, *options)


def rebuild(cache: Store, build: Build, pin: str | None = None) -> dict:
    if build.out.exists() or not build.planetiler.is_file():
        raise DataError("输出目录已存在或找不到本地 Planetiler")
    fingerprint, items = inputs(cache, build, pin)
    cache.verify(list(items.values()))
    build.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=build.out.parent, prefix=".offline-build-") as temp:
        work = Path(temp)
        paths = _materialize(cache, build, work, items)
        _base(build, work, paths)
        _enhance(build, work, paths)
        result = work / "complete"
        if not (result / "manifest.json").is_file():
            raise DataError("derive-package.mjs 未产生区域包清单，请核对构建工具和 Node.js 版本")
        manifest = validate_directory(result, validate_directory_name=False)
        if build.terrain_floor is not None:
            manifest["terrain_floor_m"] = build.terrain_floor
        manifest["source_index_sha256"] = fingerprint
        manifest["source_files"] = {i["path"]: i["sha256"] for i in items.values()}
        atomic_write(result / "manifest.json", canonical(manifest))
        if build.out.exists():
            raise DataError("发布期间输出目录已被占用")
        result.rename(build.out)
        return manifest
