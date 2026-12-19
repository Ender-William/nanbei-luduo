"""从 OSM PBF 提取带街道的门牌地址，供本地检索索引合并。"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import osmium


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--osm", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    return parser.parse_args()


class AddressHandler(osmium.SimpleHandler):
    def __init__(self) -> None:
        super().__init__()
        self.rows: dict[tuple[str, float, float], dict] = {}

    def node(self, node) -> None:
        if not node.location.valid():
            return
        self._add(
            "node",
            node.id,
            node.tags,
            node.location.lon,
            node.location.lat,
        )

    def way(self, way) -> None:
        locations = [
            (node.location.lon, node.location.lat)
            for node in way.nodes
            if node.location.valid()
        ]
        if not locations:
            return
        lon = sum(value[0] for value in locations) / len(locations)
        lat = sum(value[1] for value in locations) / len(locations)
        self._add("way", way.id, way.tags, lon, lat)

    def _add(self, kind: str, object_id: int, tags, lon: float, lat: float):
        housenumber = str(tags.get("addr:housenumber") or "").strip()
        street = str(
            tags.get("addr:street")
            or tags.get("addr:place")
            or ""
        ).strip()
        if not housenumber or not street:
            return
        name = f"{housenumber} {street}"
        key = (name, round(lon, 5), round(lat, 5))
        if key in self.rows:
            return
        aliases = [
            street,
            str(tags.get("addr:city") or "").strip(),
            str(tags.get("addr:postcode") or "").strip(),
        ]
        self.rows[key] = {
            "id": f"address-{kind}-{object_id}",
            "name": name,
            "address": name,
            "aliases": [alias for alias in aliases if alias and alias != name],
            "lon": round(lon, 7),
            "lat": round(lat, 7),
        }


def main() -> int:
    args = parse_args()
    if not args.osm.is_file():
        raise SystemExit(f"OSM 文件不存在：{args.osm}")
    handler = AddressHandler()
    processor = osmium.FileProcessor(str(args.osm)).with_locations()
    for obj in processor:
        if obj.is_node():
            handler.node(obj)
        elif obj.is_way():
            handler.way(obj)
    rows = sorted(handler.rows.values(), key=lambda row: (
        row["name"], row["lon"], row["lat"],
    ))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps({"addresses": rows}, ensure_ascii=False),
        encoding="utf-8",
    )
    print(json.dumps({
        "osm": str(args.osm),
        "out": str(args.out),
        "addresses": len(rows),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
