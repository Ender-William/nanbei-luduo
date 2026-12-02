"""矢量区域包的只读目录、ZIP 导入与可恢复删除。

区域包只在运行时目录中存在，不进入源码仓库。导入流程先解压到
staging 并完成结构与内容校验，再以目录改名切换；校验失败时旧包
保持原样。删除只把目录移入 ``.trash-*``，便于人工恢复。
"""

from __future__ import annotations

import json
import re
import shutil
import sqlite3
import uuid
import zipfile

from . import revisions
from datetime import datetime, timezone
from pathlib import Path

REGION_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$")
STYLE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
TILE_PATTERN = re.compile(r"^tiles/(\d{1,2})/(\d{1,10})/(\d{1,10})\.mvt$")
MAX_ARCHIVE_BYTES = 64 * 1024 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024 * 1024
MAX_MEMBERS = 20_000_000
MAX_ZOOM = 22
ROOT_FILES = frozenset({"manifest.json", "search.json", "search.sqlite"})
SEARCH_FORMAT = "sqlite-fts5"
SEARCH_META_FORMAT = "pseudos-search-fts5"
SEARCH_SCHEMA_VERSION = "1"
PLACE_COLUMNS = frozenset({
    "id",
    "name",
    "address",
    "aliases",
    "category",
    "lon",
    "lat",
    "layer",
    "source_class",
    "rank",
})
SEARCH_TABLES = ("places", "places_fts", "places_rtree", "meta")


class VectorPackageError(ValueError):
    """矢量包 ZIP、manifest 或目录状态不合法。"""


def list_installed(root: str | Path) -> list[dict]:
    """列出运行时目录中的矢量包；不读取瓦片内容。"""
    base = Path(root)
    if not base.is_dir():
        return []
    rows = []
    for directory in sorted(base.iterdir()):
        if not directory.is_dir() or not REGION_PATTERN.fullmatch(directory.name):
            continue
        try:
            active = revisions.current(directory)
            manifest = _read_manifest(active)
            rows.append(_package_row(active, manifest))
        except (OSError, ValueError, json.JSONDecodeError):
            continue
    return rows


def import_zip(
    root: str | Path,
    archive_path: str | Path,
    *,
    expected_region: str | None = None,
) -> dict:
    """校验 ZIP → staging → 原子替换；失败保留旧包。"""
    archive = Path(archive_path)
    _validate_archive(archive)
    base = Path(root)
    base.mkdir(parents=True, exist_ok=True)
    staging = base / f".staging-{uuid.uuid4().hex}"
    try:
        manifest = _extract_and_validate(archive, staging)
        region = str(manifest["region_code"])
        if expected_region and region != expected_region:
            raise VectorPackageError("矢量包区域与请求不一致")
        final = base / region
        with revisions.PUBLICATION_LOCK:
            try:
                active = revisions.publish(staging, final, manifest["package_version"])
            except ValueError as error:
                raise VectorPackageError(str(error)) from error
            return _package_row(active, manifest)
    except (zipfile.BadZipFile, OSError, RuntimeError) as error:
        raise VectorPackageError("矢量包 ZIP 无法读取或写入") from error
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def delete_installed(root: str | Path, region: str) -> bool:
    """把包移入可恢复的 ``.trash-*`` 目录，不直接递归删除。"""
    if not REGION_PATTERN.fullmatch(str(region or "")):
        raise VectorPackageError("地图区域代码不合法")
    base = Path(root)
    package = base / region
    with revisions.PUBLICATION_LOCK:
        if not package.is_dir() or revisions.state(package).get("deleted"):
            return False
        trash = base / f".trash-{region}-{uuid.uuid4().hex}"
        try:
            package.rename(trash)
        except PermissionError:
            # Windows readers may still hold an index in the original flat package.
            active = revisions.state(package)
            active["deleted"] = True
            revisions.write_state(package, active)
        return True


def _validate_archive(archive: Path) -> None:
    """确认上传文件存在、体积受限且确实是 ZIP。"""
    if not archive.is_file():
        raise VectorPackageError("矢量包 ZIP 不存在")
    if archive.stat().st_size > MAX_ARCHIVE_BYTES:
        raise VectorPackageError("矢量包 ZIP 超过部署上限（64GiB）")
    if not zipfile.is_zipfile(archive):
        raise VectorPackageError("矢量包必须是 ZIP")


def _extract_and_validate(archive: Path, staging: Path) -> dict:
    """安全解压并验证包结构、瓦片路径与本地检索索引。"""
    staging.mkdir(parents=True)
    with zipfile.ZipFile(archive) as bundle:
        infos = bundle.infolist()
        if len(infos) > MAX_MEMBERS:
            raise VectorPackageError("ZIP 文件成员数超过部署上限")
        prefix = _common_prefix(infos)
        _extract_members(bundle, infos, prefix, staging)
    manifest = _read_manifest(staging, validate_directory_name=False)
    _write_manifest(staging, manifest)
    if not any(staging.rglob("*.mvt")):
        raise VectorPackageError("矢量包没有 .mvt 瓦片")
    _validate_search_payload(staging, manifest)
    return manifest


def _extract_members(
    bundle: zipfile.ZipFile,
    infos: list[zipfile.ZipInfo],
    prefix: str,
    staging: Path,
) -> None:
    """逐个复制成员并限制解压总量，拒绝链接、加密与非法路径。"""
    total = 0
    for info in infos:
        if info.is_dir():
            continue
        relative = _safe_relative(info.filename, prefix)
        _validate_member(info, relative)
        total += info.file_size
        if total > MAX_UNCOMPRESSED_BYTES:
            raise VectorPackageError("ZIP 解压后超过部署上限（1TiB）")
        target = staging / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        with bundle.open(info) as source, target.open("wb") as sink:
            shutil.copyfileobj(source, sink)


def _validate_member(info: zipfile.ZipInfo, relative: str) -> None:
    """只接受 manifest、索引与坐标合法的 MVT 瓦片。"""
    mode = (info.external_attr >> 16) & 0o170000
    if mode == 0o120000:
        raise VectorPackageError("矢量包不允许符号链接")
    if info.flag_bits & 0x1:
        raise VectorPackageError("矢量包不允许加密成员")
    if relative in ROOT_FILES:
        return
    match = TILE_PATTERN.fullmatch(relative)
    if match is None:
        raise VectorPackageError(f"不允许的文件路径：{relative}")
    z, x, y = (int(value) for value in match.groups())
    if z > MAX_ZOOM or x >= 1 << z or y >= 1 << z:
        raise VectorPackageError(f"瓦片坐标不合法：{relative}")


def _common_prefix(infos: list[zipfile.ZipInfo]) -> str:
    """识别扁平或单一根目录 ZIP，并拒绝重复成员。"""
    names = [
        _normalize_name(info.filename)
        for info in infos
        if not info.is_dir()
    ]
    folded = [name.casefold() for name in names]
    if len(folded) != len(set(folded)):
        raise VectorPackageError("ZIP 包含重复成员路径")
    if "manifest.json" in names:
        return ""
    roots = {
        name.split("/", 1)[0]
        for name in names
        if name.count("/") == 1 and name.endswith("/manifest.json")
    }
    if len(roots) != 1:
        raise VectorPackageError("ZIP 根目录必须包含 manifest.json")
    return roots.pop() + "/"


def _safe_relative(name: str, prefix: str) -> str:
    """把成员转换为 staging 内相对路径并拦截越界。"""
    normalized = _normalize_name(name)
    if prefix and not normalized.startswith(prefix):
        raise VectorPackageError("ZIP 文件不在统一根目录")
    relative = normalized[len(prefix):]
    parts = relative.split("/") if relative else []
    if (
        not relative
        or relative.startswith("/")
        or ":" in relative
        or any(part in {"", ".", ".."} for part in parts)
    ):
        raise VectorPackageError("ZIP 包含越界路径")
    return "/".join(parts)


def _normalize_name(name: str) -> str:
    """统一 ZIP 路径分隔符，去掉无意义的 ``./`` 前缀。"""
    normalized = str(name).replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized


def _read_manifest(
    directory: Path,
    *,
    validate_directory_name: bool = True,
) -> dict:
    """读取、规范化并校验区域包 manifest。"""
    path = directory / "manifest.json"
    if not path.is_file():
        raise VectorPackageError("区域包缺少 manifest.json")
    try:
        raw = json.loads(path.read_text("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise VectorPackageError("manifest.json 不是合法 JSON") from error
    manifest = _normalized_manifest(raw)
    _validate_manifest(
        manifest,
        directory.name if validate_directory_name else None,
    )
    return manifest


def _write_manifest(directory: Path, manifest: dict) -> None:
    """把规范化后的 manifest 写回包目录，供 map-data 按同一份契约读取。"""
    (directory / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _normalized_manifest(manifest) -> dict:
    """规范化样式字段：样式名小写去空白，styles 去重且以 profile 开头。

    样式名同时是浏览器瓦片 URL 的路径段，必须与 map-data 的
    ``manifestStyles`` 判定保持同一拼写，避免前端按目录声明的样式请求
    却命中 404。
    """
    if not isinstance(manifest, dict):
        raise VectorPackageError("manifest 不是对象")
    normalized = dict(manifest)
    profile = _normalized_style(
        manifest.get("style_profile"),
        "manifest 样式不合法",
    )
    normalized["style_profile"] = profile
    styles = manifest.get("styles")
    if styles is not None:
        names = _normalized_style_list(styles, "manifest styles 不合法")
        normalized["styles"] = [profile] + [
            name for name in names if name != profile
        ]
    return normalized


def _normalized_style(value, message: str) -> str:
    """去空白并转小写后校验样式名，返回可用于瓦片 URL 的规范拼写。"""
    text = str(value or "").strip().lower()
    if not STYLE_PATTERN.fullmatch(text):
        raise VectorPackageError(message)
    return text


def _normalized_style_list(value, message: str) -> list[str]:
    """校验并去重 styles 列表；空列表视为非法，避免契约歧义。"""
    if not isinstance(value, list) or not value:
        raise VectorPackageError(message)
    names: list[str] = []
    for item in value:
        name = _normalized_style(item, message)
        if name not in names:
            names.append(name)
    return names


def _validate_manifest(manifest, directory_name: str | None) -> None:
    """校验 map-data 启动时会依赖的关键 manifest 字段。"""
    if not isinstance(manifest, dict):
        raise VectorPackageError("manifest 不是对象")
    region = str(manifest.get("region_code") or "")
    if not REGION_PATTERN.fullmatch(region):
        raise VectorPackageError("manifest 区域代码不合法")
    if directory_name and region != directory_name:
        raise VectorPackageError("manifest 区域与目录不一致")
    if manifest.get("format") not in {"pseudos-vector", "mvt"}:
        raise VectorPackageError("manifest format 不合法")
    if not str(manifest.get("region_name") or "").strip():
        raise VectorPackageError("manifest 缺少区域名称")
    if not str(manifest.get("package_version") or "").strip():
        raise VectorPackageError("manifest 缺少版本")
    _normalized_style(manifest.get("style_profile"), "manifest 样式不合法")
    if manifest.get("styles") is not None:
        _normalized_style_list(manifest.get("styles"), "manifest styles 不合法")
    search_format = manifest.get("search_format")
    if search_format not in {None, "", "json", SEARCH_FORMAT}:
        raise VectorPackageError("manifest search_format 不合法")
    _validate_zoom(manifest.get("min_zoom"), manifest.get("max_zoom"))
    _validate_bbox(manifest.get("bbox"))


def _validate_zoom(min_zoom, max_zoom) -> None:
    """校验层级为整数且满足 0 <= min <= max <= 22。"""
    if (
        not isinstance(min_zoom, int)
        or isinstance(min_zoom, bool)
        or not isinstance(max_zoom, int)
        or isinstance(max_zoom, bool)
        or min_zoom < 0
        or max_zoom > MAX_ZOOM
        or min_zoom > max_zoom
    ):
        raise VectorPackageError("manifest 层级不合法")


def _validate_bbox(bbox) -> None:
    """校验 [west,south,east,north] 的数值与顺序。"""
    if not isinstance(bbox, list) or len(bbox) != 4:
        raise VectorPackageError("manifest bbox 不合法")
    if not all(isinstance(value, (int, float)) for value in bbox):
        raise VectorPackageError("manifest bbox 不合法")
    west, south, east, north = bbox
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise VectorPackageError("manifest bbox 不合法")


def _validate_search_payload(directory: Path, manifest: dict) -> None:
    """SQLite 索引优先；旧包继续接受 ``search.json``。"""
    declared = str(manifest.get("search_format") or "")
    if declared not in {"", "json", SEARCH_FORMAT}:
        raise VectorPackageError("manifest search_format 不合法")
    database = directory / "search.sqlite"
    if declared == SEARCH_FORMAT:
        if not database.is_file():
            raise VectorPackageError("manifest 声明 search.sqlite 但包内缺失")
        _validate_search_database(database, manifest)
        return
    if database.is_file() and not declared:
        raise VectorPackageError("manifest 缺少 search_format")
    _validate_search_index(directory / "search.json", manifest)


def _validate_search_database(path: Path, manifest: dict) -> None:
    """只读核对 SQLite 检索库的完整性、结构与条目数。"""
    try:
        connection = sqlite3.connect(_readonly_database_uri(path), uri=True)
        try:
            _check_database_integrity(connection)
            tables = _search_tables(connection)
            _check_search_schema(connection, tables)
            meta = _read_search_meta(connection)
            count = int(
                connection.execute("SELECT COUNT(*) FROM places").fetchone()[0]
            )
            _validate_search_meta(meta, manifest, count)
            _validate_entry_count(manifest, count, required=True)
            _validate_search_bytes(manifest, path.stat().st_size)
            _probe_search_tables(connection)
        finally:
            connection.close()
    except sqlite3.Error as error:
        raise VectorPackageError(
            "search.sqlite 不是合法 SQLite 检索库"
        ) from error


def _readonly_database_uri(path: Path) -> str:
    """生成 SQLite 只读 URI，避免校验过程改动待导入文件。"""
    return path.resolve().as_uri() + "?mode=ro"


def _check_database_integrity(connection: sqlite3.Connection) -> None:
    """用 quick_check 拦截截断或页结构损坏的数据库。"""
    row = connection.execute("PRAGMA quick_check").fetchone()
    if row is None or str(row[0]) != "ok":
        raise VectorPackageError("search.sqlite 完整性校验失败")


def _search_tables(connection: sqlite3.Connection) -> dict[str, str]:
    """读取包内建表语句，供虚拟表契约核对。"""
    return {
        str(name): str(sql or "")
        for name, sql in connection.execute(
            "SELECT name, sql FROM sqlite_master WHERE type = 'table'"
        )
    }


def _check_search_schema(
    connection: sqlite3.Connection,
    tables: dict[str, str],
) -> None:
    """核对四张表、关键字段与 FTS5/R*Tree 虚拟表声明。"""
    for name in SEARCH_TABLES:
        if name not in tables:
            raise VectorPackageError(f"search.sqlite 缺少 {name}")
    _require_columns(connection, "places", PLACE_COLUMNS)
    _require_columns(
        connection,
        "places_fts",
        {"name", "address", "aliases_text"},
    )
    _require_columns(
        connection,
        "places_rtree",
        {"rowid", "min_lon", "max_lon", "min_lat", "max_lat"},
    )
    _require_columns(connection, "meta", {"key", "value"})
    fts_sql = _compact_sql(tables["places_fts"])
    tokens = ("usingfts5", "content=''", "detail=none", "columnsize=0")
    if not all(token in fts_sql for token in tokens):
        raise VectorPackageError("search.sqlite 的 places_fts 不符合 FTS5 契约")
    if "usingrtree(" not in _compact_sql(tables["places_rtree"]):
        raise VectorPackageError("search.sqlite 的 places_rtree 不是 R*Tree")


def _require_columns(
    connection: sqlite3.Connection,
    table: str,
    required: frozenset[str] | set[str],
) -> None:
    """表名来自内部常量；缺少任一必需字段即拒绝。"""
    actual = {
        str(row[1])
        for row in connection.execute(f"PRAGMA table_info({table})")
    }
    missing = required - actual
    if missing:
        raise VectorPackageError(
            f"search.sqlite 的 {table} 缺少字段：{','.join(sorted(missing))}"
        )


def _compact_sql(sql: str) -> str:
    """忽略大小写与空白差异后匹配虚拟表声明。"""
    return "".join(sql.lower().split())


def _read_search_meta(connection: sqlite3.Connection) -> dict[str, str]:
    """读取检索库元数据；缺表由 schema 校验先行拦截。"""
    rows = connection.execute("SELECT key, value FROM meta").fetchall()
    return {str(key): str(value) for key, value in rows}


def _validate_search_meta(
    meta: dict[str, str],
    manifest: dict,
    count: int,
) -> None:
    """核对格式、版本、区域以及元数据与实际行数。"""
    if meta.get("format") != SEARCH_META_FORMAT:
        raise VectorPackageError("search.sqlite 的 format 不合法")
    if meta.get("schema_version") != SEARCH_SCHEMA_VERSION:
        raise VectorPackageError("search.sqlite 的 schema_version 不受支持")
    if meta.get("region_code") != str(manifest.get("region_code") or ""):
        raise VectorPackageError("search.sqlite 区域与 manifest 不一致")
    package_version = str(manifest.get("package_version") or "")
    if meta.get("package_version") != package_version:
        raise VectorPackageError("search.sqlite 版本与 manifest 不一致")
    try:
        declared = int(meta.get("entry_count", ""))
    except ValueError as error:
        raise VectorPackageError(
            "search.sqlite 的 entry_count 不合法"
        ) from error
    if declared != count:
        raise VectorPackageError(
            "search.sqlite 的 entry_count 与实际行数不一致"
        )


def _probe_search_tables(connection: sqlite3.Connection) -> None:
    """实际查询一次虚拟表，防止仅有声明的空壳通过校验。"""
    connection.execute(
        "SELECT rowid FROM places_fts WHERE places_fts MATCH 'a*' LIMIT 1"
    ).fetchone()
    connection.execute("SELECT rowid FROM places_rtree LIMIT 1").fetchone()


def _validate_entry_count(
    manifest: dict,
    actual: int,
    *,
    required: bool = False,
) -> None:
    """manifest 声明的条目数必须与实际索引一致。"""
    if "search_entries" not in manifest:
        if required:
            raise VectorPackageError("manifest 缺少 search_entries")
        return
    declared = manifest.get("search_entries")
    if (
        not isinstance(declared, int)
        or isinstance(declared, bool)
        or declared != actual
    ):
        raise VectorPackageError("manifest search_entries 与索引条目数不一致")


def _validate_search_bytes(manifest: dict, actual: int) -> None:
    """SQLite 包必须登记准确的文件体积。"""
    declared = manifest.get("search_bytes")
    if (
        not isinstance(declared, int)
        or isinstance(declared, bool)
        or declared != actual
    ):
        raise VectorPackageError("manifest search_bytes 与 search.sqlite 不一致")


def _validate_search_index(path: Path, manifest: dict) -> None:
    """确认旧包本地检索索引存在且包含 places 列表。"""
    if not path.is_file():
        raise VectorPackageError("矢量包缺少 search.sqlite 或 search.json")
    try:
        parsed = json.loads(path.read_text("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise VectorPackageError("search.json 不是合法 JSON") from error
    places = parsed.get("places") if isinstance(parsed, dict) else None
    if not isinstance(places, list):
        raise VectorPackageError("search.json 缺少 places 列表")
    _validate_entry_count(manifest, len(places))


def _package_row(directory: Path, manifest: dict) -> dict:
    """把运行时目录与 manifest 归一化为前端列表行。

    manifest 已带 tile_count/total_bytes 时不扫描整个 tiles 目录，
    避免安装大量区域包后设置页列表被文件系统遍历拖慢。
    """
    tile_count = manifest.get("tile_count")
    size_bytes = manifest.get("total_bytes")
    if not isinstance(tile_count, int) or not isinstance(size_bytes, int):
        files = [path for path in directory.rglob("*") if path.is_file()]
        tile_count = sum(1 for path in files if path.suffix.lower() == ".mvt")
        size_bytes = sum(path.stat().st_size for path in files)
    return {
        "region_code": manifest["region_code"],
        "region_name": manifest.get("region_name") or manifest["region_code"],
        "package_version": manifest.get("package_version") or "unknown",
        "style_profile": manifest.get("style_profile") or "",
        "min_zoom": manifest.get("min_zoom"),
        "max_zoom": manifest.get("max_zoom"),
        "bbox": manifest.get("bbox"),
        "tile_count": tile_count,
        "size_bytes": size_bytes,
        "attribution": manifest.get("attribution") or "",
        "installed_at": datetime.fromtimestamp(
            directory.stat().st_mtime, timezone.utc
        ).isoformat(),
    }
