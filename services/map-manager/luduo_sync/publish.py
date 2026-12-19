"""从读取服务的活动地图目录发布可匿名下载的内容寻址数据。"""
from __future__ import annotations

import tempfile
from pathlib import Path

from luduo_manager.mapdata import packages, revisions

from .archive import files_under, regular, write_archive
from .locking import writer_lock
from .store import DataError, Store, validate_path


def map_directories(root: Path, *, allow_empty=False) -> dict[str, Path]:
    result = {}
    for anchor in sorted(root.iterdir()):
        if not packages.REGION_PATTERN.fullmatch(anchor.name) or regular(anchor):
            continue
        pointer = anchor / revisions.POINTER
        regular(pointer)
        state = revisions.state(anchor)
        if not isinstance(state, dict) or "current" not in state:
            raise DataError("无效的活动版本指针")
        if state.get("deleted") is True:
            continue
        current = state["current"]
        if current is not None and not isinstance(current, str):
            raise DataError("活动版本标识无效")
        version = revisions.directory(anchor, current)
        if any(regular(p) for p in (version.parent.parent, version.parent, version)):
            raise DataError("无效的版本目录")
        if not regular(version / "manifest.json"):
            raise DataError(f"找不到活动地图 {anchor.name}")
        result[validate_path(anchor.name)] = version
    if not allow_empty and not result:
        raise DataError("没有可发布的地图")
    return result


def _package_files(root: Path):
    for name in sorted(packages.ROOT_FILES):
        if regular(root / name):
            yield name, root / name
    for subdir in ("tiles", "terrain"):
        if not (root / subdir).exists():
            continue
        for name, path in files_under(root / subdir, subdir + "/"):
            packages.validate_member_name(name)
            yield name, path


def _export_map(cache: Store, path: Path, previous: dict) -> dict:
    name = f"maps/{path.name}.zip"
    with tempfile.TemporaryDirectory(dir=cache.root) as temp:
        archive = Path(temp) / "map.zip"
        write_archive(archive, _package_files(path))
        manifest = packages.validate_directory(path)
        version = str(manifest["package_version"])
        item = cache.put(archive, name, "map", version=version, region=path.name,
                         layers=",".join(manifest["vector_layers"]),
                         terrain=manifest["terrain"].get("format", "none"),
                         search=manifest.get("search_format") or "json")
    if previous.get("version") == version and item["sha256"] != previous["sha256"]:
        raise DataError(f"{path.name} 数据变化需要使用新的 package_version")
    return item


def publish(cache: Store, maps: Path, *, resources=None, sources: Store | None = None) -> str:
    """不复制管理状态或历史版本。上游变更或任意文件失败均不切换索引。"""
    maps = maps.resolve(strict=True)
    if cache.root == maps or cache.root in maps.parents or maps in cache.root.parents:
        raise DataError("发布仓库应与运行数据分开放置")
    with writer_lock(cache.root):
        previous = {i["path"]: i for i in cache.entries(optional=True)}
        dirs = map_directories(maps)
        entries = [_export_map(cache, path, previous.get(f"maps/{code}.zip", {}))
                   for code, path in dirs.items()]
        if resources:
            entries.extend(resources(cache))
        if sources:
            for item in sources.verify():
                if item["kind"] != "source":
                    raise DataError("附带原料必须来自原料仓库")
                entries.append(cache.put(sources.blob(item), item["path"], "source"))
        if dirs != map_directories(maps):
            raise DataError("导出期间活动地图已切换，请重试")
        return cache.commit(entries)
