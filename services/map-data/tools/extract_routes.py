"""从本地 OSM PBF/XML 提取徒步、骑行和轨道交通关系，按行输出 GeoJSON。"""
from __future__ import annotations

import argparse
import json
import os
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

try:
    import osmium
except ModuleNotFoundError:
    osmium = None

MODES = {
    "hiking": "hiking_routes", "foot": "hiking_routes", "walking": "hiking_routes",
    "bicycle": "cycling_routes", "mtb": "cycling_routes",
    "subway": "transit", "tram": "transit", "light_rail": "transit", "train": "transit",
    "monorail": "transit", "funicular": "transit",
}
RELATION_KEYS = ("name", "name:zh", "name:en", "ref", "network", "colour", "operator")
WAY_KEYS = ("surface", "sac_scale", "foot", "bicycle", "oneway", "access", "railway")
STOP_KEYS = ("name", "name:zh", "name:en", "railway", "wheelchair")
STOP_ROLES = ("stop", "platform")


def selected(tags, keys) -> dict:
    """仅保留渲染、检索和拾取需要的非空标签。"""
    return {key: value for key in keys if (value := tags.get(key))}


class RouteIndex:
    """保留共线路段的所有关系，忽略重复成员、站台边缘和非运营路线。"""

    def __init__(self):
        self.ways = defaultdict(list)
        self.stops = defaultdict(list)

    def add(self, relation) -> None:
        tags = relation.tags
        mode = tags.get("route")
        if mode not in MODES or tags.get("type") not in {"route", "network", "superroute"}:
            return
        if tags.get("state") in {"proposed", "construction", "abandoned", "disused"}:
            return
        meta = {**selected(tags, RELATION_KEYS), "route": mode,
                "layer": MODES[mode], "route_id": relation.id}
        seen = set()
        for member in relation.members:
            key = (member.type, member.ref)
            if key in seen:
                continue
            if member.type == "w" and not member.role.startswith(STOP_ROLES):
                self.ways[member.ref].append(meta)
            elif (member.type == "n" and meta["layer"] == "transit"
                  and member.role.startswith(STOP_ROLES)):
                self.stops[member.ref].append(meta)
            else:
                continue
            seen.add(key)


def segments(refs, positions):
    """节点缺失时断开，不跨缺口连直线。重复点和孤立点都不写入线路。"""
    segment = []
    for ref in refs:
        point = positions.get(ref)
        if point is None:
            if len(segment) > 1:
                yield segment
            segment = []
            continue
        if segment and abs(point[0] - segment[-1][0]) > 180:
            exit_point, entry_point = date_line(segment[-1], point)
            if segment[-1] != exit_point:
                segment.append(exit_point)
            if len(segment) > 1:
                yield segment
            segment = [entry_point]
        if not segment or point != segment[-1]:
            segment.append(point)
    if len(segment) > 1:
        yield segment


def date_line(start, end):
    """避免日期变更线两侧相邻节点在投影后变成横贯世界的长线。"""
    edge = 180 if start[0] > 0 else -180
    width = end[0] + 2 * edge - start[0]
    ratio = (edge - start[0]) / width if width else 0
    latitude = start[1] + (end[1] - start[1]) * ratio
    return (edge, latitude), (-edge, latitude)


def members(source):
    """三个顺序扫描只保存所选关系引用的道路和坐标，不建立全量节点内存索引。"""
    index = RouteIndex()
    for relation in osmium.FileProcessor(str(source), osmium.osm.RELATION):
        index.add(relation)
    ways = []
    nodes = set(index.stops)
    selected_ways = osmium.filter.IdFilter(index.ways.keys())
    for way in osmium.FileProcessor(str(source), osmium.osm.WAY).with_filter(selected_ways):
        refs = [node.ref for node in way.nodes]
        nodes.update(refs)
        ways.append((way.id, refs, selected(way.tags, WAY_KEYS)))
    locations, stops = {}, {}
    selected_nodes = osmium.filter.IdFilter(nodes)
    for node in osmium.FileProcessor(str(source), osmium.osm.NODE).with_filter(selected_nodes):
        if not node.location.valid():
            continue
        locations[node.id] = (node.location.lon, node.location.lat)
        if node.id in index.stops:
            stops[node.id] = selected(node.tags, STOP_KEYS)
    return index, ways, locations, stops


def features(source):
    index, ways, locations, stops = members(source)
    for way, refs, tags in ways:
        for part in segments(refs, locations):
            for route in index.ways[way]:
                yield "LineString", part, {**route, **tags, "osm_way": way}
    for node, tags in stops.items():
        for route in index.stops[node]:
            meta = {k: v for k, v in route.items() if not k.startswith("name")}
            yield "Point", locations[node], {**meta, **tags, "osm_node": node,
                                              "station": route["route"]}


def extract(source: Path, destination: Path, *, allow_empty: bool = False) -> dict:
    if osmium is None:
        raise RuntimeError("请安装 services/map-data/requirements-build.txt 中的构建依赖")
    if destination.exists():
        raise FileExistsError(f"输出已存在：{destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    counts = Counter()
    file = tempfile.NamedTemporaryFile(dir=destination.parent, mode="w", encoding="utf-8",
                                       prefix=".routes-", delete=False)
    try:
        with file:
            for kind, coords, tags in features(source):
                geometry = {"type": kind, "coordinates": coords}
                row = {"type": "Feature", "geometry": geometry, "properties": tags}
                file.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
                counts[tags["layer"]] += 1
        if not counts and allow_empty:
            return {}
        if not counts:
            raise ValueError("源文件没有可用的路线关系")
        os.link(file.name, destination)
    finally:
        Path(file.name).unlink(missing_ok=True)
    return dict(counts)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--osm", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--allow-empty", action="store_true", help="无关系时保留底图，不声明路线图层")
    args = parser.parse_args()
    print(json.dumps(extract(args.osm, args.out, allow_empty=args.allow_empty), ensure_ascii=False))


if __name__ == "__main__":
    main()
