"""面向制图维护者的本地提取目录查询。生成计划不会下载或修改现有地图。"""
from __future__ import annotations

import hashlib
import json
import re
import tomllib
from pathlib import Path

from .http import check_url
from .providers import parse_plan
from .sources import MAX_JSON
from .store import DataError, Store, decode_index

INDEX = "catalog/geofabrik.json"
CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}")


def _bounds(geometry: dict) -> list:
    if geometry["type"] not in {"Polygon", "MultiPolygon"}:
        raise DataError("区域目录需要多边形边界")
    polygons = geometry["coordinates"]
    if geometry["type"] == "Polygon":
        polygons = [polygons]
    west, south, east, north = 180, 90, -180, -90
    for polygon in polygons:
        for point in polygon[0]:
            x, y = point[:2]
            if (type(x) not in (int, float) or type(y) not in (int, float)
                    or not -180 <= x <= 180 or not -90 <= y <= 90):
                raise DataError("区域目录坐标不合法")
            west, south = min(west, x), min(south, y)
            east, north = max(east, x), max(north, y)
    if west >= east or south >= north:
        raise DataError("区域目录缺少有效边界")
    return [west, south, east, north]


def _record(feature: dict) -> dict:
    props = feature["properties"]
    url = props["urls"]["pbf"]
    parsed = check_url(url)
    if (parsed.scheme != "https" or parsed.hostname != "download.geofabrik.de"
            or parsed.port not in (None, 443) or not parsed.path.endswith(".osm.pbf")):
        raise DataError("提取文件必须来自 Geofabrik 的公开 HTTPS 地址")
    codes = props.get("iso3166-1:alpha2", [])
    if not isinstance(codes, list) or not all(isinstance(value, str) for value in codes):
        raise DataError("提取区域 ISO 代码无效")
    if not all(isinstance(props[k], str) and props[k] for k in ("id", "name")):
        raise DataError("提取区域标识或名称缺失")
    return {"id": props["id"], "name": props["name"], "iso": codes, "url": url,
            "parent": str(props.get("parent") or ""), "bounds": _bounds(feature["geometry"])}


def _rows(payload: bytes) -> list[dict]:
    try:
        obj = json.loads(payload)
        if obj["type"] != "FeatureCollection" or not isinstance(obj["features"], list):
            raise DataError("请检查 Geofabrik 的区域目录")
        rows = [_record(feature) for feature in obj["features"]]
        if not rows or len({item["id"] for item in rows}) != len(rows):
            raise DataError("区域目录为空或包含重复区域")
        return rows
    except (TypeError, KeyError, IndexError, RecursionError, ValueError) as error:
        raise DataError("无法读取 Geofabrik 区域目录") from error


def search(cache: Store, query="", pin=None) -> dict:
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and pin != fingerprint:
        raise DataError("区域目录所在的索引 SHA-256 与指定值不符")
    item = next((i for i in decode_index(raw) if i["path"] == INDEX and i["kind"] == "source"), None)
    if not item or item["bytes"] > MAX_JSON:
        raise DataError("请先同步含 catalog 的原料计划")
    cache.verify([item])
    rows = _rows(cache.blob(item).read_bytes())
    term = query.strip().casefold()
    matches = [r for r in rows if any(term in v.casefold() for v in [r["id"], r["name"], *r["iso"]])]
    return {"sha256": fingerprint, "items": matches}


def _select(items, specs):
    rows = {row["id"]: row for row in items}
    selected = {}
    for spec in specs:
        code, _, key = spec.partition("=")
        if not CODE.fullmatch(code) or code.upper() in selected or key not in rows:
            raise DataError("请指定不重复的区域代码和目录内的完整提取标识，例如 MC=monaco")
        selected[code.upper()] = rows[key]
    if not selected:
        raise DataError("尚未指定提取区域")
    return selected


def plan(cache: Store, specs: list[str], out: Path, *, terrain=False, pin=None, osm_only=False):
    data = search(cache, pin=pin)
    selected = _select(data["items"], specs)
    lines = ["# Geofabrik 原料索引 SHA-256 " + data["sha256"]]
    if not osm_only:
        lines.append('groups = ["reference", "catalog", "fonts"]')
    lines.extend(["", "[osm]"])
    lines.extend(f'{code} = {json.dumps(row["url"])}' for code, row in selected.items())
    if terrain:
        bounds = [row["bounds"] for row in selected.values()]
        if any(e - w > 180 for w, _, e, _ in bounds):
            raise DataError("地形覆盖可能跨日期线，请手工拆分边界")
        lines.extend(["", "[terrain]", "bounds = " + json.dumps(bounds)])
    text = "\n".join(lines) + "\n"
    files = parse_plan(tomllib.loads(text))
    with out.open("x", encoding="utf8", newline="\n") as file:
        file.write(text)
    return {"sha256": data["sha256"], "path": str(out), "files": len(files)}
