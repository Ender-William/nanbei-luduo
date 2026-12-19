"""将本地一度 HGT 网格切为小端 Float32 高程瓦片。构建和读取均可离线进行。"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import struct
import sys
import tempfile
from array import array
from functools import lru_cache
from pathlib import Path

MAX_LATITUDE = 85.05112878
GRID_SIZES = (1201, 3601)
MAX_GRID_BYTES = max(GRID_SIZES)**2 * 2
MAX_TILES = 50_000
VOID = -32768


class HeightGrid:
    """原点在西北角。一度文件含两端采样点，坐标取值范围为 0 到 1。"""

    def __init__(self, raw: bytes):
        self.side = math.isqrt(len(raw) // 2)
        if self.side < 2 or len(raw) != self.side**2 * 2:
            raise ValueError("HGT 数据长度无效")
        self.data = array("h", raw)
        if sys.byteorder == "little":
            self.data.byteswap()

    def at(self, u: float, v: float) -> float:
        x, y = u * (self.side - 1), v * (self.side - 1)
        col, row = min(int(x), self.side - 2), min(int(y), self.side - 2)
        dx, dy = x - col, y - row
        index = row * self.side + col
        a, b = self.data[index], self.data[index + 1]
        c, d = self.data[index + self.side], self.data[index + self.side + 1]
        if VOID not in (a, b, c, d):
            return ((1 - dx) * a + dx * b) * (1 - dy) + ((1 - dx) * c + dx * d) * dy
        weights = ((1 - dx) * (1 - dy), dx * (1 - dy), (1 - dx) * dy, dx * dy)
        valid = [(h, w) for h, w in zip((a, b, c, d), weights) if h != VOID and w]
        if not valid:
            raise ValueError("HGT 采样点缺失，请先填补空洞或缩小范围")
        return sum(h * w for h, w in valid) / sum(w for _, w in valid)


def cell_name(lon: int, lat: int) -> str:
    return f"{'N' if lat >= 0 else 'S'}{abs(lat):02d}{'E' if lon >= 0 else 'W'}{abs(lon):03d}.hgt"


def read_grid(folder: Path, x: int, y: int) -> HeightGrid:
    path = folder / cell_name(x, y)
    source = path.open("rb") if path.is_file() else gzip.open(str(path) + ".gz", "rb")
    with source:
        raw = source.read(MAX_GRID_BYTES + 1)
    if len(raw) not in (2 * size**2 for size in GRID_SIZES):
        raise ValueError(f"{path.name} 仅支持 1201 或 3601 点一边的 HGT")
    return HeightGrid(raw)


def sampler(folder: Path, bounds, floor):
    west, south, east, north = bounds
    # 最外沿延伸至瓦片边缘。边界整度坐标使用包内最后一个 HGT 文件的端点。
    max_x, max_y = math.ceil(east) - 1, math.ceil(north) - 1
    load = lru_cache(maxsize=4)(read_grid)

    def sample(lon, lat):
        lon = max(west, min(east, lon))
        lat = max(south, min(north, lat))
        x, y = min(math.floor(lon), max_x), min(math.floor(lat), max_y)
        elevation = load(folder, x, y).at(lon - x, 1 - (lat - y))
        return elevation if floor is None else max(elevation, floor)

    return sample


def sample_tile(z: int, x: int, y: int, size: int, sample) -> bytes:
    """先求全局网格整数下标，确保相邻瓦片共用完全相同的边界采样点。"""
    steps = size - 1
    span = (1 << z) * steps
    longitudes = [(x * steps + i) / span * 360 - 180 for i in range(size)]
    result = []
    for j in range(size):
        world_y = (y * steps + j) / span
        lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * world_y))))
        result.extend(sample(lon, lat) for lon in longitudes)
    return struct.pack(f"<{len(result)}f", *result)


def tile_ranges(bounds, min_zoom, max_zoom):
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -MAX_LATITUDE <= south < north <= MAX_LATITUDE):
        raise ValueError("覆盖范围无效")
    if not 0 <= min_zoom <= max_zoom <= 22:
        raise ValueError("地形层级无效")
    top = (1 - math.asinh(math.tan(math.radians(north))) / math.pi) / 2
    bottom = (1 - math.asinh(math.tan(math.radians(south))) / math.pi) / 2
    ranges = []
    count = 0
    for zoom in range(min_zoom, max_zoom + 1):
        side = 1 << zoom
        cols = range(math.floor((west + 180) / 360 * side), math.ceil((east + 180) / 360 * side))
        rows = range(max(0, math.floor(top * side)), min(side, math.ceil(bottom * side)))
        count += len(cols) * len(rows)
        if count > MAX_TILES:
            raise ValueError("输出瓦片过多，请按区域分批制作")
        ranges.append((zoom, cols, rows))
    return ranges


def publish_tile_rows(root, zoom, columns, rows, size, sample):
    for x in columns:
        folder = root / str(zoom) / str(x)
        folder.mkdir(parents=True)
        for y in rows:
            raw = sample_tile(zoom, x, y, size, sample)
            (folder / f"{y}.dem").write_bytes(raw)


def build(folder, out, bounds, min_zoom, max_zoom, size=33, floor=None) -> dict:
    if out.exists():
        raise FileExistsError(f"输出已存在：{out}")
    if not 2 <= size <= 257 or (floor is not None and not math.isfinite(floor)):
        raise ValueError("采样数或高程下界无效")
    ranges = tile_ranges(bounds, min_zoom, max_zoom)
    sample = sampler(folder, bounds, floor)
    out.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".dem-build-") as temp:
        staging = Path(temp) / "terrain"
        for zoom, columns, rows in ranges:
            publish_tile_rows(staging, zoom, columns, rows, size, sample)
            count += len(columns) * len(rows)
        if out.exists():
            raise FileExistsError(f"输出已存在：{out}")
        staging.rename(out)
    return {"tiles": count, "bytes": count * size**2 * 4, "grid": size,
            "min_zoom": min_zoom, "max_zoom": max_zoom}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hgt-dir", type=Path, required=True)
    parser.add_argument("--bounds", required=True, help="西,南,东,北")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--min-zoom", type=int, default=10)
    parser.add_argument("--max-zoom", type=int, default=14)
    parser.add_argument("--size", type=int, default=33)
    parser.add_argument("--floor", type=float, help="可选的高程下界，单位为米")
    args = parser.parse_args()
    bounds = tuple(map(float, args.bounds.split(",")))
    result = build(args.hgt_dir, args.out, bounds, args.min_zoom, args.max_zoom, args.size, args.floor)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
