"""按离线制图区域生成明确的上游文件表。"""
from __future__ import annotations

import math
from dataclasses import dataclass

from .http import check_url
from .store import DIGEST, DataError, validate_path

OFFICIAL = "https://raw.githubusercontent.com/organicmaps/organicmaps/master/data"
SKADI = "https://elevation-tiles-prod.s3.amazonaws.com/skadi"
MAX_CELLS = 4096
GROUPS = {
    "reference": {
        "sources/natural_earth_vector.sqlite.zip":
            "https://naciscdn.org/naturalearth/packages/natural_earth_vector.sqlite.zip",
        "sources/water-polygons-split-3857.zip":
            "https://osmdata.openstreetmap.de/download/water-polygons-split-3857.zip",
        "sources/lake_centerline.shp.zip":
            "https://github.com/acalcutt/osm-lakelines/releases/latest/download/lake_centerline.shp.zip",
    },
    "catalog": {
        "catalog/countries.json": f"{OFFICIAL}/countries.json",
        "catalog/countries_meta.txt": f"{OFFICIAL}/countries_meta.txt",
        "catalog/geofabrik.json": "https://download.geofabrik.de/index-v1.json",
    },
    "fonts": {
        f"fonts/{name}.ttf": f"{OFFICIAL}/fonts/{name}.ttf"
        for name in ("07_roboto_medium", "02_droidsans-fallback")
    },
}


@dataclass(frozen=True)
class Source:
    path: str
    url: str
    sha256: str = ""

    def __post_init__(self):
        validate_path(self.path)
        check_url(self.url)
        if self.sha256 and not DIGEST.fullmatch(self.sha256):
            raise DataError("源文件 SHA-256 无效")


def _cells(bounds):
    if not isinstance(bounds, list) or len(bounds) != 4:
        raise DataError("地形范围应包含西、南、东、北四个坐标")
    if not all(type(x) in (float, int) for x in bounds):
        raise DataError("地形范围坐标应为数值")
    w, s, e, n = bounds
    if not -180 <= w < e <= 180 or not -90 <= s < n <= 90:
        raise DataError("地形范围不合法，跨日期线时请拆分两个范围")
    for y in range(math.floor(s), math.ceil(n)):
        lat = f"{'S' if y < 0 else 'N'}{abs(y):02d}"
        for x in range(math.floor(w), math.ceil(e)):
            name = f"{lat}{'W' if x < 0 else 'E'}{abs(x):03d}.hgt.gz"
            yield "terrain/" + name, f"{SKADI}/{lat}/{name}"


def _plan_rows(plan: dict):
    for name in plan.get("groups", []):
        if name not in GROUPS:
            raise DataError(f"未知数据组 {name}")
        yield from GROUPS[name].items()
    for region, url in plan.get("osm", {}).items():
        if "/" in validate_path(region) or not url.endswith(".osm.pbf"):
            raise DataError("OSM 需要区域代码与 .osm.pbf 文件地址")
        yield f"osm/{region}.osm.pbf", url
    if "terrain" in plan and set(plan["terrain"]) != {"bounds"}:
        raise DataError("地形配置需要 bounds")
    for area in plan.get("terrain", {}).get("bounds", []):
        yield from _cells(area)
    yield from plan.get("files", {}).items()


def parse_plan(plan: dict) -> list[Source]:
    if not isinstance(plan, dict) or set(plan) - {"groups", "osm", "terrain", "files", "sha256"}:
        raise DataError("无法识别的数据源配置项")
    rows = {}
    checksums = plan.get("sha256", {})
    try:
        for path, url in _plan_rows(plan):
            source = Source(path, url, checksums.get(path, ""))
            if rows.setdefault(path.lower(), source) != source:
                raise DataError("数据源目标文件冲突")
            if len(rows) > MAX_CELLS:
                raise DataError("数据源过多，请按区域分批制图")
        if not rows or set(checksums) - {s.path for s in rows.values()}:
            raise DataError("制图原料清单为空或 SHA-256 包含未知文件")
        return list(rows.values())
    except (AttributeError, TypeError) as exc:
        raise DataError("数据源配置类型错误") from exc
