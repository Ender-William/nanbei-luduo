"""从已经校验的 Linux 工具仓库解包，绝不执行缓存中的脚本。"""
import argparse
import shutil
import sys
import tarfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/map-manager"))

from luduo_sync.providers import parse_plan
from luduo_sync.store import DataError, Store, digest


def unpack(cache: Store, target: Path) -> None:
    with (ROOT / "tools/offline/linux-x64.toml").open("rb") as handle:
        plan = {p.path: p.sha256 for p in parse_plan(tomllib.load(handle))}
    entries = cache.verify()
    if any(not sha for sha in plan.values()) or {i["path"]: i["sha256"] for i in entries} != plan:
        raise DataError("工具缓存不匹配，请按照 linux-x64.toml 重新准备")
    for item in entries:
        name = item["path"]
        file = target / name
        with cache.blob(item).open("rb") as source, file.open("xb") as out:
            shutil.copyfileobj(source, out)
        if digest(file) != plan[name]:
            raise DataError("工具文件复制时发生变化")
        if name != "planetiler.jar":
            _extract(file, target / ("jre" if name == "jre.tar.gz" else "node-local"))


def _extract(file: Path, folder: Path) -> None:
    if not hasattr(tarfile, "data_filter"):
        raise DataError("请使用提供 tarfile.data_filter 的 Python 3.11.4+ 或 3.12+")
    with tarfile.open(file) as archive:
        names = {p.name.split("/")[0] for p in archive}
        if len(names) != 1:
            raise DataError("工具包目录不符合预期")
        staging = folder.with_suffix(".partial")
        staging.mkdir()
        archive.extractall(staging, filter="data")
    (staging / names.pop()).rename(folder)
    staging.rmdir()
    file.unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cache", type=Path)
    parser.add_argument("target", type=Path)
    options = parser.parse_args()
    try:
        unpack(Store(options.cache), options.target)
    except (OSError, DataError, tarfile.TarError) as error:
        parser.error(str(error))
