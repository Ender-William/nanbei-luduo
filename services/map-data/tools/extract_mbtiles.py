"""把 MBTiles 转换为 Pseudos 只读矢量区域包。

只在构建阶段运行；产物写入运行时数据目录，不进入 Git。
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mbtiles", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--region-code", required=True)
    parser.add_argument("--region-name", required=True)
    parser.add_argument("--level", default="country")
    parser.add_argument("--parent-code", default="")
    parser.add_argument("--version", default="")
    parser.add_argument("--style-profile", default="default-light")
    parser.add_argument("--style-profiles", default=None)
    parser.add_argument("--vector-layers", default=None)
    parser.add_argument("--terrain-format", default=None)
    parser.add_argument("--terrain-path", default=None)
    parser.add_argument("--terrain-min-zoom", type=int, default=None)
    parser.add_argument("--terrain-max-zoom", type=int, default=None)
    parser.add_argument("--style-version", default="")
    parser.add_argument("--attribution", default=(
        "© OpenMapTiles © OpenStreetMap contributors"
    ))
    parser.add_argument("--force", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not args.mbtiles.is_file():
        fail(f"MBTiles 不存在：{args.mbtiles}")
    if args.out.exists() and not args.force:
        fail(f"输出目录已存在：{args.out}（使用 --force 才会替换）")
    version = args.version.strip() or datetime.now(timezone.utc).strftime(
        "%Y.%m.%d-%H%M%S"
    )
    staging = args.out.with_name(f".{args.out.name}.staging-{os.getpid()}")
    if staging.exists():
        remove_tree(staging)
    staging.mkdir(parents=True)
    try:
        with sqlite3.connect(args.mbtiles) as connection:
            metadata = dict(
                connection.execute("select name, value from metadata")
            )
            bounds = parse_bounds(metadata.get("bounds"))
            min_zoom = int(metadata.get("minzoom", "0"))
            max_zoom = int(metadata.get("maxzoom", "14"))
            rows = connection.execute(
                "select zoom_level, tile_column, tile_row, tile_data "
                "from tiles order by zoom_level, tile_column, tile_row"
            )
            tile_count = 0
            total_bytes = 0
            skipped_empty = 0
            digest = hashlib.sha256()
            for zoom, column, row, raw in rows:
                data = decode_tile(raw)
                if not data:
                    skipped_empty += 1
                    continue
                xyz_y = (1 << int(zoom)) - 1 - int(row)
                target = staging / "tiles" / str(zoom) / str(column)
                target.mkdir(parents=True, exist_ok=True)
                (target / f"{xyz_y}.mvt").write_bytes(data)
                digest.update(data)
                tile_count += 1
                total_bytes += len(data)
        if skipped_empty:
            print(f"跳过 {skipped_empty} 个空瓦片", file=sys.stderr)
        if tile_count == 0:
            fail("MBTiles 没有任何瓦片")
        manifest = {
            "format": "pseudos-vector",
            "region_code": args.region_code,
            "region_name": args.region_name,
            "parent_code": args.parent_code or None,
            "level": args.level,
            "bbox": bounds,
            "package_version": version,
            "style_profile": args.style_profile,
            "style_version": args.style_version or version,
            "min_zoom": min_zoom,
            "max_zoom": max_zoom,
            "tile_path": (
                f"/v1/packages/{args.region_code}/tiles/"
                f"{args.style_profile}/{{z}}/{{x}}/{{y}}.mvt"
            ),
            "search_index_version": version,
            "attribution": args.attribution,
            "source": "OpenStreetMap + Planetiler/OpenMapTiles",
            "tile_count": tile_count,
            "total_bytes": total_bytes,
            "tile_checksum": digest.hexdigest(),
            "generated_at": datetime.now(timezone.utc).isoformat(),
        }
        manifest.update(build_capabilities(
            style_profile=args.style_profile,
            style_profiles=args.style_profiles,
            vector_layers=args.vector_layers,
            terrain_format=args.terrain_format,
            terrain_path=args.terrain_path,
            terrain_min_zoom=args.terrain_min_zoom,
            terrain_max_zoom=args.terrain_max_zoom,
        ))
        (staging / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        activate(staging, args.out, args.force)
        print(json.dumps({
            "output": str(args.out),
            "tiles": tile_count,
            "bytes": total_bytes,
            "sha256": manifest["tile_checksum"],
        }, ensure_ascii=False))
        return 0
    except Exception as error:
        remove_tree(staging)
        print(str(error), file=sys.stderr)
        return 1


def decode_tile(raw: bytes) -> bytes:
    if raw[:2] == b"\x1f\x8b":
        return gzip.decompress(raw)
    return raw


def build_capabilities(
    *,
    style_profile: str,
    style_profiles: str | None,
    vector_layers: str | None,
    terrain_format: str | None = None,
    terrain_path: str | None = None,
    terrain_min_zoom: int | None = None,
    terrain_max_zoom: int | None = None,
) -> dict:
    """构建 manifest 能力字段，供 MVT 包和测试复用。"""
    profiles = normalize_capability_names(
        style_profiles,
        infer_style_profiles(style_profile),
        "style_profiles",
    )
    layers = normalize_capability_names(
        vector_layers,
        ["base"],
        "vector_layers",
    )
    terrain = build_terrain_capability(
        terrain_format,
        terrain_path,
        terrain_min_zoom,
        terrain_max_zoom,
    )
    return {
        "style_profiles": profiles,
        "vector_layers": layers,
        "terrain": terrain,
    }


def infer_style_profiles(style_profile: str) -> list[str]:
    profile = str(style_profile or "").strip().lower()
    if profile.startswith("vehicle"):
        return ["vehicle"]
    if profile.startswith("outdoors"):
        return ["outdoors"]
    return ["default", "vehicle", "outdoors"]


def normalize_capability_names(
    raw: str | None,
    fallback: list[str],
    field: str,
) -> list[str]:
    values = fallback if raw is None else raw.split(",")
    names: list[str] = []
    for value in values:
        name = value.strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", name):
            raise ValueError(f"{field} 含有不合法名称")
        if name not in names:
            names.append(name)
    if not names:
        raise ValueError(f"{field} 必须是非空数组")
    return names


def build_terrain_capability(
    terrain_format: str | None,
    terrain_path: str | None,
    terrain_min_zoom: int | None,
    terrain_max_zoom: int | None,
) -> dict:
    if terrain_format is None:
        return {"enabled": False}
    format_name = terrain_format.strip().lower()
    expected_extension = "png" if format_name == "dem-rgb" else "dem"
    canonical_path = re.fullmatch(
        rf"/v1/packages/[^/]+/terrain/\{{z\}}/\{{x\}}/\{{y\}}\.{expected_extension}",
        terrain_path or "",
    )
    if (
        format_name not in {"float32", "dem-rgb"}
        or not terrain_path
        or canonical_path is None
        or terrain_min_zoom is None
        or terrain_max_zoom is None
        or not 0 <= terrain_min_zoom <= terrain_max_zoom <= 22
    ):
        raise ValueError("terrain 字段不合法")
    return {
        "enabled": True,
        "format": format_name,
        "tile_path": terrain_path,
        "min_zoom": terrain_min_zoom,
        "max_zoom": terrain_max_zoom,
    }


def parse_bounds(value: str | None) -> list[float]:
    if not value:
        return [-180.0, -85.05112878, 180.0, 85.05112878]
    parts = [float(part) for part in value.split(",")]
    if len(parts) != 4:
        fail(f"bounds 不合法：{value}")
    return parts


def activate(staging: Path, out: Path, force: bool) -> None:
    if not out.exists():
        rename_with_retry(staging, out)
        return
    if not force:
        fail(f"输出目录已存在：{out}")
    backup = out.with_name(f".{out.name}.backup")
    if backup.exists():
        remove_tree(backup)
    rename_with_retry(out, backup)
    rename_with_retry(staging, out)


def rename_with_retry(source: Path, target: Path, attempts: int = 6) -> None:
    """Windows 扫描/索引可能短暂占用目录；有界重试后仍失败则抛出。"""
    delay = 0.05
    for attempt in range(1, attempts + 1):
        try:
            source.rename(target)
            return
        except OSError as error:
            transient = (
                isinstance(error, PermissionError)
                or getattr(error, "winerror", None) == 32
            )
            if not transient or attempt == attempts:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.5)


def remove_tree(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)


def fail(message: str) -> None:
    raise RuntimeError(message)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error
