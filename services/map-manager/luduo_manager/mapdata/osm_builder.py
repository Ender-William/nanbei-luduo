"""从 OSM PBF 构建并安装矢量区域包。

构建期工具链（Node 24、Java 21、Planetiler、map-data 工具）由部署环境
挂载到 ``MAP_BUILDER_ROOT``；运行时地图仍只读取安装后的本地区域包。
本模块只在管理员显式触发时联网下载 OSM 数据，属于地图包更新操作。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
import uuid
import zipfile
from dataclasses import asdict, dataclass, field, fields as dataclass_fields
from pathlib import Path

from luduo_manager.mapdata.packages import import_zip
from luduo_sync.deploy import active
from luduo_sync.http import check_url, download, probe
from luduo_sync.rebuild import Build, inputs, rebuild
from luduo_sync.sources import validate_source
from luduo_sync.store import DIGEST, DataError, Store
from . import build_history

ALLOWED_OSM_HOSTS = ("download.openstreetmap.fr", "download.bbbike.org", "download.geofabrik.de")
DEFAULT_OSM_SOURCE_ROOT = "https://download.openstreetmap.fr/extracts/"
OSM_SOURCE_HOST = "download.openstreetmap.fr"
OSM_CONTINENTS = (
    "europe",
    "asia",
    "africa",
    "north-america",
    "south-america",
    "central-america",
    "oceania",
    "russia",
)
MAX_PBF_BYTES = 1024 * 1024 * 1024 * 1024
MAX_LOG_LINES = 200
BATCH_POLL_SECONDS = 0.25
LOGGER = logging.getLogger(__name__)
_REGION_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_VERSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,48}$")


class BuildError(ValueError):
    """构建请求或构建工具不合法。"""


class BuildUnavailable(BuildError):
    """服务器未安装构建工具链。"""


@dataclass
class BuildJob:
    id: str
    region_code: str
    region_name: str
    osm_url: str
    bounds: str
    max_zoom: int
    version: str
    region_name_en: str = ""
    parent_name_en: str = ""
    parent_region_code: str = ""
    parent_name: str = ""
    source_root: str = ""
    offline: bool = False
    source_index_sha256: str = ""
    terrain_attribution: str = ""
    terrain_floor: float | None = None
    compact_overviews: bool = False
    source_code: str = ""
    status: str = "queued"
    download_status: str = "queued"
    convert_status: str = "waiting"
    stage: str = "排队中"
    downloaded_bytes: int = 0
    total_bytes: int = 0
    log: list[str] = field(default_factory=list)
    error: str = ""
    result: dict | None = None
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None


_JOBS: dict[str, BuildJob] = {}
_JOBS_LOCK = threading.Lock()
_SUBMIT_LOCK = threading.Lock()
_HISTORY_FOLDER: Path | None = None
_DOWNLOAD_QUEUE: list[str] = []
_CONVERT_QUEUE: list[str] = []
_QUEUE_COND = threading.Condition()
_WORKERS: dict[str, threading.Thread] = {}
_JOB_CONTEXT: dict[str, tuple[Path, Path]] = {}
_MAX_PREFETCH = 3
_LARGE_CONVERT_LOCK = threading.Lock()
_WORKER_SETTINGS_PATH = Path(
    os.environ.get(
        "MAP_BUILD_SETTINGS_PATH", str(Path(os.getenv("MAP_STATE_ROOT", ".runtime/state")) / "build-settings.json")
    )
)


def _initial_worker_count(env_key: str, default: int) -> int:
    value = os.environ.get(env_key, "")
    try:
        return max(1, min(8, int(value)))
    except (TypeError, ValueError):
        return default


_DOWNLOAD_WORKERS = _initial_worker_count("MAP_BUILD_DOWNLOAD_WORKERS", 4)
_CONVERT_WORKERS = _initial_worker_count("MAP_BUILD_CONVERT_WORKERS", 2)
try:
    _saved_workers = json.loads(
        _WORKER_SETTINGS_PATH.read_text(encoding="utf-8")
    )
    _DOWNLOAD_WORKERS = max(
        1, min(8, int(_saved_workers.get("download_workers", _DOWNLOAD_WORKERS)))
    )
    _CONVERT_WORKERS = max(
        1, min(4, int(_saved_workers.get("convert_workers", _CONVERT_WORKERS)))
    )
except (OSError, ValueError, TypeError, AttributeError):
    pass

_BATCH: dict | None = None
_BATCH_CANCEL = False
_BATCH_LOCK = threading.Lock()


def restore_history(state: Path) -> None:
    global _HISTORY_FOLDER
    with _JOBS_LOCK:
        _HISTORY_FOLDER = state / "build-history"
        known = {item.name for item in dataclass_fields(BuildJob)}
        _JOBS.clear()
        for record in build_history.recover(_HISTORY_FOLDER):
            try:
                job = BuildJob(**{key: record[key] for key in known if key in record})
                if not isinstance(job.log, list) or not all(isinstance(line, str) for line in job.log):
                    raise ValueError("任务日志格式无效")
                _JOBS[job.id] = job
            except (TypeError, ValueError) as error:
                LOGGER.warning("跳过无效构建记录 %s %s", record["id"], error)


def _save_job(job: BuildJob) -> None:
    if _HISTORY_FOLDER is not None:
        build_history.save(_HISTORY_FOLDER, asdict(job))


def _validate_url(value: str) -> str:
    url = value.strip()
    try:
        parsed = check_url(url)
    except DataError as exc:
        raise BuildError(str(exc)) from exc
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_OSM_HOSTS or parsed.port not in (None, 443):
        raise BuildError("仅支持 OSM France、BBBike、Geofabrik 的 HTTPS 匿名 PBF 数据源")
    if not parsed.path.endswith((".osm.pbf", ".pbf")):
        raise BuildError("OSM 数据地址必须以 .osm.pbf 或 .pbf 结尾")
    return url


def _validate_source_root(value: str) -> str:
    url = (value or DEFAULT_OSM_SOURCE_ROOT).strip()
    if not url.endswith("/"):
        url += "/"
    try:
        parsed = check_url(url)
    except DataError as exc:
        raise BuildError(str(exc)) from exc
    if (parsed.scheme != "https" or parsed.hostname != OSM_SOURCE_HOST or parsed.port not in (None, 443)
            or not parsed.path.startswith("/extracts/")):
        raise BuildError(
            "OSM 数据源必须是 https://download.openstreetmap.fr/extracts/"
        )
    return url


def _slug(value: str) -> str:
    text = unicodedata.normalize("NFKD", value or "")
    text = text.encode("ascii", "ignore").decode().lower()
    text = text.replace("&", "and").replace("'", "")
    return re.sub(r"[^a-z0-9]+", "_", text).strip("_")


def _pbf_exists(url: str) -> bool:
    try:
        info = probe(_validate_url(url))
        return not info.size or info.size <= MAX_PBF_BYTES
    except (OSError, ValueError):
        return False


def resolve_osm_extract(
    source_root: str,
    region_name_en: str,
    region_name: str,
    region_code: str,
    group: str = "",
    parent_name_en: str = "",
) -> str:
    """从固定 OSM 数据源根按区域名解析到 PBF URL；不要求用户填模板。"""
    root = _validate_source_root(source_root)
    names = [region_name_en, region_name]
    if parent_name_en:
        # 省级/地区级条目在 OSM 镜像上通常没有独立 PBF，回退到母国
        # 提取（例如 Abkhazia -> Georgia），转换后仍以原区域名安装。
        names.append(parent_name_en)
    candidates = []
    for value in names:
        slug = _slug(value)
        if slug and slug not in candidates:
            candidates.append(slug)
    code_slug = _slug(region_code)
    if code_slug and code_slug not in candidates:
        candidates.append(code_slug)
    order = list(OSM_CONTINENTS)
    preferred = {
        "europe": "europe",
        "greater-china": "asia",
        "world": "",
    }.get(group, "")
    order.sort(key=lambda item: item != preferred)
    for continent in order:
        for slug in candidates:
            for sep in (slug, slug.replace("_", "-")):
                url = f"{root}{continent}/{sep}-latest.osm.pbf"
                if _pbf_exists(url):
                    return url
    raise BuildError(
        f"未能在 OSM 数据源中定位区域「{region_name}」；"
        "系统会尝试母国提取，若仍失败请在设置中选择国家条目"
    )


def _zoom(raw) -> int:
    if raw is None:
        return 14
    if type(raw) not in (int, str) or not re.fullmatch(r"[0-9]{1,2}", str(raw).strip()):
        raise BuildError("max_zoom 必须是整数")
    if not 0 <= int(raw) <= 16:
        raise BuildError("max_zoom 必须位于 0..16")
    return int(raw)


def _bounds(raw) -> str:
    if not raw:
        return ""
    try:
        values = [round(float(part), 6) for part in str(raw).split(",")]
        west, south, east, north = values
    except ValueError as exc:
        raise BuildError("bounds 必须是 west,south,east,north") from exc
    if not (-180 <= west < east <= 180 and -85 <= south < north <= 85):
        raise BuildError("bounds 经纬度范围不合法，边界保留六位小数")
    return ",".join(f"{value:.6f}" for value in values)


def _source_fields(payload: dict, bounds: str) -> dict:
    if type(payload.get("offline", False)) is not bool:
        raise BuildError("offline 必须为布尔值")
    offline = payload.get("offline", False) or os.environ.get("MAP_BUILD_OFFLINE") == "1"
    url = str(payload.get("osm_url") or "").strip()
    root = str(payload.get("source_root") or "").strip()
    if not offline:
        if any(key in payload for key in ("terrain_floor", "source_index_sha256", "source_code",
                                          "compact_overviews")) or payload.get("terrain_attribution"):
            raise BuildError("指定原料、地形或压缩概览时请启用离线制图")
        return {"offline": False, "osm_url": _validate_url(url) if url else "",
                "source_root": "" if url else _validate_source_root(root)}
    if url or root:
        raise BuildError("离线制图不接受远程地址")
    terrain = str(payload.get("terrain_attribution") or "").strip()
    if terrain and (not bounds or len(terrain) > 1024):
        raise BuildError("地形需要边界与不超过 1024 字的署名")
    floor = payload.get("terrain_floor")
    if floor is not None and (not terrain or type(floor) not in (int, float)
                              or not -sys.float_info.max <= floor <= sys.float_info.max):
        raise BuildError("地形最低海拔必须为有效米数并提供署名")
    compact = payload.get("compact_overviews", False)
    pin = payload.get("source_index_sha256", "")
    source = payload.get("source_code", "")
    if type(compact) is not bool or not isinstance(pin, str) or (pin and not DIGEST.fullmatch(pin)):
        raise BuildError("compact_overviews 必须为布尔值，原料 SHA-256 必须为 64 位小写十六进制")
    if not isinstance(source, str) or (source and not _REGION_RE.fullmatch(source)):
        raise BuildError("原料代码无效")
    return {"offline": True, "osm_url": "", "source_root": "", "source_code": source,
            "source_index_sha256": pin, "compact_overviews": compact, "terrain_floor": floor,
            "terrain_attribution": terrain}


def _validate_payload(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise BuildError("构建请求必须是 JSON 对象")
    code = str(payload.get("region_code") or "").strip().upper()
    if not _REGION_RE.fullmatch(code):
        raise BuildError("区域代码只能包含字母、数字、下划线或连字符")
    name = str(payload.get("region_name") or "").strip()
    if not 1 <= len(name) <= 80:
        raise BuildError("区域名称长度必须为 1..80")
    version = str(payload.get("version") or time.strftime("%Y.%m.%d-1")).strip()
    if not _VERSION_RE.fullmatch(version):
        raise BuildError("版本号只能包含字母、数字、点、下划线或连字符")
    bounds = _bounds(payload.get("bounds"))
    return {
        "region_code": code, "region_name": name, "version": version,
        "region_name_en": str(payload.get("region_name_en") or "").strip(),
        "parent_name_en": str(payload.get("parent_name_en") or "").strip(),
        "parent_region_code": str(payload.get("parent_region_code") or "").strip().upper(),
        "parent_name": str(payload.get("parent_name") or "").strip(),
        "bounds": bounds, "max_zoom": _zoom(payload.get("max_zoom")),
        **_source_fields(payload, bounds),
    }


def _legacy_tool(root: Path, name: str):
    path = root / name
    if path.is_file():
        return path
    return next((file for file in root.glob("**/" + name) if "toolchains" not in file.relative_to(root).parts), None)


def _builder_paths(root: Path) -> dict[str, Path]:
    if not root.is_dir():
        raise BuildUnavailable(
            "服务器未安装 OSM 构建工具链（MAP_BUILDER_ROOT 不存在）"
        )
    current = root / "luduo-current"
    if current.exists() or current.is_symlink():
        # 固定同一发布目录，安装脚本在任务执行期间切换软链接也不会混用工具。
        release = current.resolve()
        node = release / "node-local/bin/node"
        java = release / "jre/bin/java"
        planetiler = release / "planetiler.jar"
        script = release / "app/services/map-data/tools/build-package.mjs"
    else:
        node = next(iter(sorted(root.glob("node-*/bin/node"))), None)
        java = root / "jre/bin/java"
        planetiler = _legacy_tool(root, "planetiler.jar")
        script = _legacy_tool(root, "mapdata/tools/build-package.mjs")
    if not all(path and path.is_file() for path in (node, java, planetiler, script)):
        raise BuildUnavailable(
            "OSM 构建工具链不完整：需要 Node 24、Java 21、"
            "planetiler.jar 与 mapdata/tools"
        )
    return {
        "root": root,
        "node": node,
        "java_home": java.parent.parent,
        "planetiler": planetiler,
        "build_tool": script,
        "sources": _source_cache(root),
    }


def _source_cache(root: Path) -> dict[str, Path]:
    """Planetiler 构建源缓存；缺失时仍允许在线下载但会提示。"""
    names = {
        "water-polygons": "water-polygons-split-3857.zip",
        "natural-earth": "natural_earth_vector.sqlite.zip",
        "lake-centerlines": "lake_centerline.shp.zip",
    }
    folder = root / "sources"
    deployment = root / "reference-data"
    if (deployment / "deployment.json").exists():
        try:
            folder = active(deployment) / "raw/sources"
        except (OSError, ValueError) as exc:
            raise BuildUnavailable("构建机参考数据校验失败，请重新同步") from exc
    found: dict[str, Path] = {}
    for key, filename in names.items():
        path = folder / filename
        if path.is_file():
            found[key] = path
    if folder != root / "sources" and len(found) != len(names):
        raise BuildUnavailable("构建机参考资料不完整，请检查原料计划")
    return found


def _record_log(job: BuildJob, line: str) -> None:
    text = line.rstrip()
    if not text:
        return
    with _JOBS_LOCK:
        job.log.append(text)
        if len(job.log) > MAX_LOG_LINES:
            del job.log[: len(job.log) - MAX_LOG_LINES]


def _download_osm(job: BuildJob, target: Path) -> None:
    if job.offline:
        return

    def progress(count, total):
        with _JOBS_LOCK:
            job.downloaded_bytes = count
            job.total_bytes = total

    try:
        url = _validate_url(job.osm_url)
        metadata = probe(url)
        result = download(url, target, metadata, progress=progress)
        validate_source("osm/source.osm.pbf", target)
        progress(result.size, result.size)
    except DataError as exc:
        raise BuildError(str(exc)) from exc


def _local_store() -> Store:
    state = _HISTORY_FOLDER.parent if _HISTORY_FOLDER else Path(".runtime/state")
    return Store(Path(os.environ.get("MAP_SOURCE_CACHE") or state / "sources"))


def _local_build(job: BuildJob, paths: dict) -> Build:
    return Build(
        code=job.region_code, name=job.region_name, version=job.version,
        out=paths["root"] / "builds" / job.id / "package",
        bounds=job.bounds, max_zoom=job.max_zoom,
        service=paths["build_tool"].parents[1], planetiler=paths["planetiler"],
        node=str(paths["node"]), python=os.environ.get("MAP_BUILD_PYTHON") or sys.executable,
        java_home=paths["java_home"], terrain_attribution=job.terrain_attribution,
        source_code=job.source_code, compact=job.compact_overviews, terrain_floor=job.terrain_floor,
    )


def _pin_sources(job: BuildJob, paths: dict) -> None:
    try:
        job.source_index_sha256, selected = inputs(
            _local_store(), _local_build(job, paths), pin=job.source_index_sha256 or None,
        )
        job.total_bytes = selected["--osm"]["bytes"]
    except (ValueError, OSError) as exc:
        raise BuildError(f"离线原料不可用 {exc}") from exc


def _run_build(
    job: BuildJob,
    paths: dict[str, Path],
    pbf: Path,
) -> Path:
    if job.offline:
        recipe = _local_build(job, paths)
        rebuild(_local_store(), recipe, pin=job.source_index_sha256)
        return recipe.out
    work = paths["root"] / "builds" / job.id
    work.mkdir(parents=True, exist_ok=True)
    out = work / "package"
    command = [
        str(paths["node"]),
        str(paths["build_tool"]),
        "--osm", str(pbf),
        "--out", str(out),
        "--region-code", job.region_code,
        "--region-name", job.region_name,
        "--planetiler", str(paths["planetiler"]),
        "--version", job.version,
        "--maxzoom", str(job.max_zoom),
        "--no-addresses",
    ]
    if job.bounds:
        command.extend(["--bounds", job.bounds])
    sources = paths["sources"]
    for key, value in sources.items():
        command.extend([f"--{key}", str(value)])
    if len(sources) == 3:
        command.extend(["--no-download", "true"])
    env = os.environ.copy()
    env["JAVA_HOME"] = str(paths["java_home"])
    env["PATH"] = (
        f"{paths['node'].parent}:{paths['java_home'] / 'bin'}:"
        f"{env.get('PATH', '')}"
    )
    size = job.total_bytes or (pbf.stat().st_size if pbf.is_file() else 0)
    if size >= 2 * 1024 * 1024 * 1024:
        heap = "-Xmx6g"
    elif size >= 1024 * 1024 * 1024:
        heap = "-Xmx5g"
    elif size >= 512 * 1024 * 1024:
        heap = "-Xmx4g"
    else:
        heap = "-Xmx2g"
    env["PSEUDOS_PLANETILER_HEAP"] = heap
    with _JOBS_LOCK:
        job.log.append(f"Planetiler 堆上限 {heap}（OSM {size} 字节）")
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
        cwd=str(work),
        bufsize=1,
    )
    assert process.stdout is not None
    for line in process.stdout:
        _record_log(job, line)
    code = process.wait()
    if code != 0:
        raise BuildError(f"Planetiler/打包工具退出码 {code}")
    return out


def _install(job: BuildJob, package_dir: Path, package_root: Path) -> dict:
    archive = package_dir.with_suffix(".zip")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zipped:
        for path in sorted(package_dir.rglob("*")):
            if path.is_file():
                zipped.write(path, path.relative_to(package_dir))
    row = import_zip(
        package_root,
        archive,
        expected_region=job.region_code,
    )
    return {
        "region_code": row.get("region_code"),
        "region_name": row.get("region_name"),
        "package_version": row.get("package_version"),
        "tile_count": row.get("tile_count"),
        "bbox": row.get("bbox"),
        "size_bytes": row.get("size_bytes"),
    }


def worker_settings() -> dict:
    """返回当前可调并发度（下载 1..8，转换 1..4）。"""
    return {
        "download_workers": _DOWNLOAD_WORKERS,
        "convert_workers": _CONVERT_WORKERS,
    }


def configure_workers(download_workers: int, convert_workers: int) -> dict:
    """运行时调整并发 worker，并持久化到构建器数据卷。"""
    global _DOWNLOAD_WORKERS, _CONVERT_WORKERS
    download = int(download_workers)
    convert = int(convert_workers)
    if not 1 <= download <= 8:
        raise BuildError("下载并发必须在 1..8 之间")
    if not 1 <= convert <= 4:
        raise BuildError("转换并发必须在 1..4 之间")
    _DOWNLOAD_WORKERS = download
    _CONVERT_WORKERS = convert
    _ensure_workers()
    with _QUEUE_COND:
        _QUEUE_COND.notify_all()
    try:
        _WORKER_SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = _WORKER_SETTINGS_PATH.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(worker_settings(), ensure_ascii=False),
            encoding="utf-8",
        )
        tmp.replace(_WORKER_SETTINGS_PATH)
    except OSError:
        pass
    return worker_settings()


def _ensure_workers() -> None:
    with _QUEUE_COND:
        for index in range(_DOWNLOAD_WORKERS):
            key = f"download-{index}"
            worker = _WORKERS.get(key)
            if worker is None or not worker.is_alive():
                _WORKERS[key] = threading.Thread(
                    target=_download_worker,
                    args=(index,),
                    name=key,
                    daemon=True,
                )
                _WORKERS[key].start()
        for index in range(_CONVERT_WORKERS):
            key = f"convert-{index}"
            worker = _WORKERS.get(key)
            if worker is None or not worker.is_alive():
                _WORKERS[key] = threading.Thread(
                    target=_convert_worker,
                    args=(index,),
                    name=key,
                    daemon=True,
                )
                _WORKERS[key].start()


def _download_worker(slot: int) -> None:
    while True:
        with _QUEUE_COND:
            while not _DOWNLOAD_QUEUE:
                if slot >= _DOWNLOAD_WORKERS:
                    return
                _QUEUE_COND.wait(timeout=2)
            if slot >= _DOWNLOAD_WORKERS:
                return
            job_id = _DOWNLOAD_QUEUE.pop(0)
        job = _JOBS.get(job_id)
        context = _JOB_CONTEXT.get(job_id)
        if job is None or context is None:
            continue
        _, builder_root = context
        pbf = builder_root / "downloads" / f"{job.id}.osm.pbf"
        try:
            pbf.parent.mkdir(parents=True, exist_ok=True)
            with _JOBS_LOCK:
                job.status = "running"
                job.download_status = "downloading"
                job.stage = "准备固定版本的离线原料" if job.offline else "下载 OSM PBF"
            _download_osm(job, pbf)
            size = job.total_bytes or pbf.stat().st_size
            target_zoom = job.max_zoom
            if size >= 2 * 1024 * 1024 * 1024:
                target_zoom = 6
            elif size >= 1024 * 1024 * 1024:
                target_zoom = 6
            elif size >= 500 * 1024 * 1024:
                target_zoom = 10
            elif size > 40 * 1024 * 1024 or job.total_bytes == 0:
                target_zoom = 12
            if not job.offline and target_zoom < job.max_zoom:
                with _JOBS_LOCK:
                    job.max_zoom = target_zoom
                    job.log.append(
                        f"OSM PBF {size} 字节较大，自动将最大层级降为 {target_zoom}"
                    )
            with _JOBS_LOCK:
                job.download_status = "completed"
                job.log.append("离线原料已固定，进入转换队列" if job.offline else "OSM PBF 下载完成，进入转换队列")
            with _QUEUE_COND:
                _CONVERT_QUEUE.append(job.id)
                _QUEUE_COND.notify_all()
            # 控制已下载但尚未转换的 PBF 数量，避免全球批量时占满磁盘。
            while True:
                with _JOBS_LOCK:
                    pending = sum(
                        1 for item in _JOBS.values()
                        if item.download_status == "completed"
                        and item.convert_status in ("waiting", "running")
                    )
                if pending < _MAX_PREFETCH:
                    break
                time.sleep(2)
        except Exception as exc:  # noqa: BLE001
            pbf.unlink(missing_ok=True)
            with _JOBS_LOCK:
                job.status = "failed"
                job.download_status = "failed"
                job.error = str(exc)[:800]
                job.stage = "下载失败"
                job.finished_at = time.time()
                _save_job(job)
            _JOB_CONTEXT.pop(job.id, None)


def _convert_worker(slot: int) -> None:
    while True:
        with _QUEUE_COND:
            while not _CONVERT_QUEUE:
                if slot >= _CONVERT_WORKERS:
                    return
                _QUEUE_COND.wait(timeout=2)
            if slot >= _CONVERT_WORKERS:
                return
            job_id = _CONVERT_QUEUE.pop(0)
        job = _JOBS.get(job_id)
        context = _JOB_CONTEXT.get(job_id)
        if job is None or context is None:
            continue
        package_root, builder_root = context
        pbf = builder_root / "downloads" / f"{job.id}.osm.pbf"
        work = builder_root / "builds" / job.id
        size = job.total_bytes or (pbf.stat().st_size if pbf.is_file() else 0)
        large = size >= 1024 * 1024 * 1024
        if large:
            _LARGE_CONVERT_LOCK.acquire()
        try:
            with _JOBS_LOCK:
                job.status = "running"
                job.convert_status = "running"
                job.stage = "转换中（Planetiler）"
            paths = _builder_paths(builder_root)
            attempts = 0
            while True:
                package_dir = _run_build(job, paths, pbf)
                with _JOBS_LOCK:
                    job.stage = "校验并安装区域包"
                try:
                    job.result = _install(job, package_dir, package_root)
                except Exception as exc:  # noqa: BLE001
                    if (
                        not job.offline and "ZIP 文件成员" in str(exc)
                        and job.max_zoom > 8
                        and attempts < 3
                    ):
                        job.max_zoom = max(8, job.max_zoom - 2)
                        attempts += 1
                        with _JOBS_LOCK:
                            job.log.append(
                                f"瓦片数超过导入上限，自动降级到 z{job.max_zoom} 重试"
                            )
                        shutil.rmtree(
                            builder_root / "builds" / job.id,
                            ignore_errors=True,
                        )
                        continue
                    raise
                break
            with _JOBS_LOCK:
                job.status = "succeeded"
                job.convert_status = "completed"
                job.stage = "构建完成"
                job.finished_at = time.time()
                _save_job(job)
        except Exception as exc:  # noqa: BLE001
            with _JOBS_LOCK:
                job.status = "failed"
                job.convert_status = "failed"
                job.error = str(exc)[:800]
                job.stage = "转换失败"
                job.finished_at = time.time()
                _save_job(job)
        finally:
            pbf.unlink(missing_ok=True)
            shutil.rmtree(work, ignore_errors=True)
            _JOB_CONTEXT.pop(job.id, None)
            if large:
                _LARGE_CONVERT_LOCK.release()


def _run_job(
    job: BuildJob,
    package_root: Path,
    builder_root: Path,
) -> None:
    """兼容旧调用：直接入队而不是在调用线程里同步构建。"""
    with _JOBS_LOCK:
        _save_job(job)
        _JOBS[job.id] = job
    _JOB_CONTEXT[job.id] = (package_root, builder_root)
    _ensure_workers()
    with _QUEUE_COND:
        _DOWNLOAD_QUEUE.append(job.id)
        _QUEUE_COND.notify_all()


def _submit(job: BuildJob, package_root: Path, builder_root: Path):
    """同一区域同时只运行一个构建，重复提交相同配方时返回已有任务。"""
    recipe = ("version", "region_name", "osm_url", "bounds", "max_zoom", "offline", "source_code",
              "source_index_sha256", "terrain_attribution", "terrain_floor", "compact_overviews")
    with _SUBMIT_LOCK:
        with _JOBS_LOCK:
            for existing in _JOBS.values():
                if existing.region_code != job.region_code or existing.status not in {"queued", "running"}:
                    continue
                if all(getattr(existing, key) == getattr(job, key) for key in recipe):
                    return job_to_dict(existing)
                raise BuildError("该区域已有不同配方的构建任务，请等它结束后再提交")
        _run_job(job, package_root, builder_root)
        return job_to_dict(job)


def start_build(payload: dict, package_root: Path, builder_root: Path) -> dict:
    fields = _validate_payload(payload)
    paths = _builder_paths(builder_root)
    if not fields["offline"] and not fields["osm_url"]:
        url = resolve_osm_extract(
            fields["source_root"],
            fields["region_name_en"],
            fields["region_name"],
            fields["region_code"],
            str(payload.get("group") or ""),
            fields["parent_name_en"],
        )
        fields["osm_url"] = url
        filename = url.rsplit("/", 1)[-1]
        region_slug = _slug(fields["region_name_en"])
        parent_slug = _slug(fields["parent_name_en"])
        if (
            parent_slug
            and parent_slug in filename
            and region_slug not in filename
        ):
            # 省级/地区级条目没有独立 PBF，统一安装成母国包，避免同一份
            # OSM 数据被重复命名为多个区域包。
            if not fields["parent_region_code"] or not fields["parent_name"]:
                raise BuildError(
                    "该地区没有独立 OSM 数据，需要安装母国包；"
                    "请在区域目录中选择母国条目"
                )
            fields["region_code"] = fields["parent_region_code"]
            fields["region_name"] = fields["parent_name"]
            fields["region_name_en"] = fields["parent_name_en"]
            fields["max_zoom"] = min(fields["max_zoom"], 12)
    job = BuildJob(id=uuid.uuid4().hex, **fields)
    if job.offline:
        _pin_sources(job, paths)
    return _submit(job, package_root, builder_root)


def job_to_dict(job: BuildJob, *, compact: bool = False) -> dict:
    data = asdict(job)
    data["log"] = "" if compact else "\n".join(job.log[-80:])
    if compact:
        # 列表接口每 3 秒轮询一次，不返回日志、原始 URL 等大字段。
        data.pop("osm_url", None)
        data.pop("bounds", None)
        data.pop("version", None)
    return data


def get_job(job_id: str) -> BuildJob | None:
    with _JOBS_LOCK:
        return _JOBS.get(job_id)


def list_jobs() -> list[dict]:
    with _JOBS_LOCK:
        jobs = list(_JOBS.values())
    return [job_to_dict(job, compact=True) for job in jobs[-2000:]]


def start_batch(
    payloads: list[dict],
    package_root: Path,
    builder_root: Path,
) -> dict:
    """按顺序构建一批区域；全局同时只允许一个批次。"""
    global _BATCH, _BATCH_CANCEL
    if not isinstance(payloads, list) or not 1 <= len(payloads) <= 5000:
        raise BuildError("批量任务数量必须为 1..5000")
    if any(not isinstance(item, dict) for item in payloads):
        raise BuildError("批量构建的每个任务都必须是 JSON 对象")
    with _BATCH_LOCK:
        if _BATCH is not None and _BATCH["status"] == "running":
            raise BuildError("已有一键下载任务进行中")
        _BATCH_CANCEL = False
        _BATCH = {
            "id": uuid.uuid4().hex,
            "status": "running",
            "total": len(payloads),
            "completed": 0,
            "failed": 0,
            "current": "",
            "errors": [],
            "started_at": time.time(),
            "finished_at": None,
        }
    threading.Thread(
        target=_run_batch,
        args=(list(payloads), package_root, builder_root),
        name="osm-build-batch",
        daemon=True,
    ).start()
    return get_batch()


def _collect_pending(pending: set[str]) -> None:
    with _JOBS_LOCK:
        results = {key: _JOBS.get(key) for key in pending}
    with _BATCH_LOCK:
        assert _BATCH is not None
        for key, job in results.items():
            if job and job.status in {"queued", "running"}:
                continue
            pending.remove(key)
            if job and job.status == "succeeded":
                _BATCH["completed"] += 1
            else:
                _BATCH["failed"] += 1
                reason = f"{job.region_name} {job.error[:200]}" if job else "构建记录已丢失"
                _BATCH["errors"].append(reason)
        _BATCH["current"] = ", ".join(results[key].region_name for key in sorted(pending))


def _run_batch(payloads: list[dict], package_root: Path, builder_root: Path) -> None:
    """只提交转换槽位能容纳的任务，取消后等已经开始的任务落盘。"""
    pending: set[str] = set()
    cursor = 0
    try:
        while pending or (cursor < len(payloads) and not _BATCH_CANCEL):
            while cursor < len(payloads) and len(pending) < _CONVERT_WORKERS and not _BATCH_CANCEL:
                payload = payloads[cursor]
                cursor += 1
                try:
                    key = start_build(payload, package_root, builder_root)["id"]
                    if key in pending:
                        raise BuildError("批次中的构建任务重复")
                    pending.add(key)
                except Exception as exc:
                    name = str(payload.get("region_name") or payload.get("region_code") or "")
                    with _BATCH_LOCK:
                        assert _BATCH is not None
                        _BATCH["failed"] += 1
                        _BATCH["errors"].append(f"{name} {str(exc)[:200]}")
            _collect_pending(pending)
            if pending:
                time.sleep(BATCH_POLL_SECONDS)
    finally:
        with _BATCH_LOCK:
            if _BATCH is not None:
                _BATCH["status"] = "canceled" if _BATCH_CANCEL else "completed"
                _BATCH["current"] = ""
                _BATCH["finished_at"] = time.time()


def get_batch() -> dict:
    with _BATCH_LOCK:
        return dict(_BATCH, errors=list(_BATCH["errors"])) if _BATCH is not None else {
            "status": "idle",
            "total": 0,
            "completed": 0,
            "failed": 0,
            "current": "",
            "errors": [],
        }


def cancel_batch() -> dict:
    global _BATCH_CANCEL
    with _BATCH_LOCK:
        _BATCH_CANCEL = True
    return get_batch()
