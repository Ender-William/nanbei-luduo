"""从 OSM PBF 构建并安装矢量区域包。

构建期工具链（Node 24、Java 21、Planetiler、map-data 工具）由部署环境
挂载到 ``MAP_BUILDER_ROOT``；运行时地图仍只读取安装后的本地区域包。
本模块只在管理员显式触发时联网下载 OSM 数据，属于地图包更新操作。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from dataclasses import asdict, dataclass, field
from pathlib import Path

from luduo_manager.mapdata.packages import import_zip
from . import build_history

ALLOWED_OSM_HOSTS = ("download.openstreetmap.fr", "download.bbbike.org")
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
        restored = [BuildJob(**record) for record in build_history.recover(_HISTORY_FOLDER)]
        _JOBS.clear()
        _JOBS.update((job.id, job) for job in restored)


def _save_job(job: BuildJob) -> None:
    if _HISTORY_FOLDER is not None:
        build_history.save(_HISTORY_FOLDER, asdict(job))


def _validate_url(value: str) -> str:
    url = value.strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_OSM_HOSTS:
        raise BuildError(
            "OSM 数据地址必须是 https://download.openstreetmap.fr 或 "
            "https://download.bbbike.org 的 PBF"
        )
    if not parsed.path.endswith((".osm.pbf", ".pbf")):
        raise BuildError("OSM 数据地址必须以 .osm.pbf 或 .pbf 结尾")
    return url


def _validate_source_root(value: str) -> str:
    url = (value or DEFAULT_OSM_SOURCE_ROOT).strip()
    if not url.endswith("/"):
        url += "/"
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != OSM_SOURCE_HOST:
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
    request = urllib.request.Request(
        url,
        method="HEAD",
        headers={
            "User-Agent": (
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/128.0 Safari/537.36"
            ),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            if response.status != 200:
                return False
            size = int(response.headers.get("content-length") or 0)
            return size == 0 or size <= MAX_PBF_BYTES
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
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


def _validate_payload(payload: dict) -> dict:
    code = str(payload.get("region_code") or "").strip().upper()
    if not _REGION_RE.match(code):
        raise BuildError("区域代码只能包含字母、数字、下划线或连字符")
    name = str(payload.get("region_name") or "").strip()
    if not 1 <= len(name) <= 80:
        raise BuildError("区域名称长度必须为 1..80")
    name_en = str(payload.get("region_name_en") or "").strip()
    parent_name_en = str(payload.get("parent_name_en") or "").strip()
    parent_region_code = str(payload.get("parent_region_code") or "").strip().upper()
    parent_name = str(payload.get("parent_name") or "").strip()
    source_root = str(payload.get("source_root") or "").strip()
    osm_url_raw = str(payload.get("osm_url") or "").strip()
    if osm_url_raw:
        osm_url = _validate_url(osm_url_raw)
        source_root = ""
    else:
        source_root = _validate_source_root(source_root)
        osm_url = ""
        if not name_en and not name:
            raise BuildError("自动解析 OSM 数据需要区域名称")
    bounds = str(payload.get("bounds") or "").strip()
    if bounds:
        parts = [part.strip() for part in bounds.split(",")]
        try:
            floats = [float(part) for part in parts]
        except ValueError as exc:
            raise BuildError("bounds 必须是 west,south,east,north") from exc
        if len(floats) != 4:
            raise BuildError("bounds 必须是 west,south,east,north")
        west, south, east, north = floats
        if not (-180 <= west < east <= 180 and -85 <= south < north <= 85):
            raise BuildError("bounds 经纬度范围不合法")
        bounds = ",".join(f"{value:.6f}" for value in floats)
    max_zoom_raw = payload.get("max_zoom")
    try:
        max_zoom = int(max_zoom_raw or 14)
    except (TypeError, ValueError) as exc:
        raise BuildError("max_zoom 必须是整数") from exc
    if not 0 <= max_zoom <= 16:
        raise BuildError("max_zoom 必须位于 0..16")
    version = str(payload.get("version") or time.strftime("%Y.%m.%d-1")).strip()
    if not _VERSION_RE.match(version):
        raise BuildError("版本号只能包含字母、数字、点、下划线或连字符")
    return {
        "region_code": code,
        "region_name": name,
        "region_name_en": name_en,
        "parent_name_en": parent_name_en,
        "parent_region_code": parent_region_code,
        "parent_name": parent_name,
        "source_root": source_root,
        "osm_url": osm_url,
        "bounds": bounds,
        "max_zoom": max_zoom,
        "version": version,
    }


def _builder_paths(root: Path) -> dict[str, Path]:
    if not root.is_dir():
        raise BuildUnavailable(
            "服务器未安装 OSM 构建工具链（MAP_BUILDER_ROOT 不存在）"
        )
    node = sorted(root.glob("node-*/bin/node"))
    planets = list(root.glob("**/planetiler.jar"))
    tools = list(root.glob("**/mapdata/tools/build-package.mjs"))
    java = root / "jre" / "bin" / "java"
    if not node or not java.is_file() or not planets or not tools:
        raise BuildUnavailable(
            "OSM 构建工具链不完整：需要 Node 24、Java 21、"
            "planetiler.jar 与 mapdata/tools"
        )
    return {
        "root": root,
        "node": node[0],
        "java_home": root / "jre",
        "planetiler": planets[0],
        "build_tool": tools[0],
        "sources": _source_cache(root),
    }


def _source_cache(root: Path) -> dict[str, Path]:
    """Planetiler 构建源缓存；缺失时仍允许在线下载但会提示。"""
    names = {
        "water-polygons": "water-polygons-split-3857.zip",
        "natural-earth": "natural_earth_vector.sqlite.zip",
        "lake-centerlines": "lake_centerline.shp.zip",
    }
    found: dict[str, Path] = {}
    for key, filename in names.items():
        path = root / "sources" / filename
        if path.is_file():
            found[key] = path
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
    opener = urllib.request.build_opener(_NoRedirect)
    url = job.osm_url
    redirects = 0
    last_error = ""
    for attempt in range(30):
        existing = target.stat().st_size if target.is_file() else 0
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/128.0 Safari/537.36"
            ),
            "Accept": "application/octet-stream",
        }
        if existing > 0:
            headers["Range"] = f"bytes={existing}-"
        request = urllib.request.Request(url, headers=headers)
        try:
            with opener.open(request, timeout=90) as response:
                status = int(getattr(response, "status", 200) or 200)
                total = int(response.headers.get("content-length") or 0)
                if status == 206:
                    content_range = response.headers.get("content-range") or ""
                    match = re.match(r"bytes\s+\d+-\d+/(\d+)", content_range)
                    if match:
                        total = int(match.group(1))
                    mode = "ab"
                    start = existing
                else:
                    mode = "wb"
                    start = 0
                    existing = 0
                if total > MAX_PBF_BYTES:
                    raise BuildError("OSM PBF 超过 1TiB 部署上限")
                with target.open(mode) as handle:
                    read = start
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        read += len(chunk)
                        if read > MAX_PBF_BYTES:
                            raise BuildError("OSM PBF 超过 1TiB 部署上限")
                        handle.write(chunk)
                        with _JOBS_LOCK:
                            job.downloaded_bytes = read
                            job.total_bytes = total
            size = target.stat().st_size
            with _JOBS_LOCK:
                job.downloaded_bytes = size
            if total and size < total:
                last_error = f"下载不完整（{size}/{total} 字节）"
                if attempt < 29:
                    time.sleep(1)
                    continue
                raise BuildError(f"OSM 下载失败：{last_error}")
            if total and size > total:
                target.unlink(missing_ok=True)
                last_error = f"下载长度异常（{size}/{total} 字节）"
                if attempt < 29:
                    time.sleep(1)
                    continue
                raise BuildError(f"OSM 下载失败：{last_error}")
            with target.open("rb") as handle:
                head = handle.read(64)
            if b"OSMHeader" not in head:
                target.unlink(missing_ok=True)
                last_error = "下载内容不是合法 OSM PBF"
                if attempt < 29:
                    time.sleep(1)
                    continue
                raise BuildError(f"OSM 下载失败：{last_error}")
            return
        except urllib.error.HTTPError as exc:
            if exc.code in (301, 302, 303, 307, 308):
                if redirects >= 4:
                    raise BuildError("OSM 下载重定向次数过多") from exc
                redirects += 1
                location = exc.headers.get("location") or ""
                url = _validate_url(urllib.parse.urljoin(url, location))
                continue
            raise BuildError(f"OSM 下载失败：HTTP {exc.code}") from exc
        except BuildError:
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = str(exc)
            if attempt < 29:
                time.sleep(1)
                continue
            raise BuildError(f"OSM 下载失败：{last_error}") from exc
    raise BuildError(f"OSM 下载失败：{last_error or '重试耗尽'}")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _run_build(
    job: BuildJob,
    paths: dict[str, Path],
    pbf: Path,
) -> Path:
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
                job.stage = "下载 OSM PBF"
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
            if target_zoom < job.max_zoom:
                with _JOBS_LOCK:
                    job.max_zoom = target_zoom
                    job.log.append(
                        f"OSM PBF {size} 字节较大，自动将最大层级降为 {target_zoom}"
                    )
            with _JOBS_LOCK:
                job.download_status = "completed"
                job.log.append("OSM PBF 下载完成，进入转换队列")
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
                        "ZIP 文件成员" in str(exc)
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


def start_build(payload: dict, package_root: Path, builder_root: Path) -> dict:
    fields = _validate_payload(payload)
    _builder_paths(builder_root)
    if not fields["osm_url"]:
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
    _run_job(job, package_root, builder_root)
    return job_to_dict(job)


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


def _run_batch(
    payloads: list[dict],
    package_root: Path,
    builder_root: Path,
) -> None:
    global _BATCH_CANCEL
    job_ids: list[str] = []
    for payload in payloads:
        if _BATCH_CANCEL:
            break
        name = str(payload.get("region_name") or payload.get("region_code") or "")
        with _BATCH_LOCK:
            assert _BATCH is not None
            _BATCH["current"] = name
        try:
            created = start_build(payload, package_root, builder_root)
            job_ids.append(created["id"])
        except Exception as exc:  # noqa: BLE001 - 单区域失败不阻断整批
            with _BATCH_LOCK:
                assert _BATCH is not None
                _BATCH["failed"] += 1
                _BATCH["errors"].append(f"{name}: {str(exc)[:200]}")
    pending = set(job_ids)
    while pending:
        finished = False
        for job_id in list(pending):
            job = _JOBS.get(job_id)
            if job is None:
                pending.discard(job_id)
                continue
            if job.status == "succeeded":
                pending.discard(job_id)
                finished = True
                with _BATCH_LOCK:
                    assert _BATCH is not None
                    _BATCH["completed"] += 1
            elif job.status == "failed":
                pending.discard(job_id)
                finished = True
                with _BATCH_LOCK:
                    assert _BATCH is not None
                    _BATCH["failed"] += 1
                    _BATCH["errors"].append(
                        f"{job.region_name}: {job.error[:200]}"
                    )
        with _BATCH_LOCK:
            assert _BATCH is not None
            active = [
                _JOBS[item].region_name for item in pending if item in _JOBS
            ]
            _BATCH["current"] = active[0] if active else ""
        if pending:
            time.sleep(2)
        elif finished:
            break
    with _BATCH_LOCK:
        if _BATCH is not None:
            _BATCH["status"] = "canceled" if _BATCH_CANCEL else "completed"
            _BATCH["current"] = ""
            _BATCH["finished_at"] = time.time()


def get_batch() -> dict:
    with _BATCH_LOCK:
        return dict(_BATCH) if _BATCH is not None else {
            "status": "idle",
            "total": 0,
            "completed": 0,
            "failed": 0,
            "current": "",
            "errors": [],
        }


def cancel_batch() -> dict:
    global _BATCH_CANCEL
    _BATCH_CANCEL = True
    return get_batch()
