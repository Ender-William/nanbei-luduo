"""使用离线原料生成独立的区域目录和字体，不改写仓库或当前服务。"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from luduo_sync.impact import DISPLAY_DATA, DISPLAY_SOURCES, FONTS, REGIONS
from luduo_sync.store import DataError, Store, canonical, decode_index, digest

from .region_catalog import build_catalog_snapshot

COUNTRIES = "catalog/countries.json"
METADATA = "catalog/countries_meta.txt"
FACES = {
    "fonts/07_roboto_medium.ttf": (
        "organic-roboto-medium.woff2",
        "4ac8e03606ffa4c37f61a6510a2080f1f37a7054f4726c214887d3b23f72e369",
    ),
    "fonts/02_droidsans-fallback.ttf": (
        "organic-droidsans-fallback.woff2",
        "21b96a0377f067833a93af3082eb28d4ffab7a8cd46bfd513286f1d64b7b0949",
    ),
}


def _refresh_catalog(cache, rows, service, output):
    baseline = json.loads((service / REGIONS).read_bytes())
    catalog = baseline
    if COUNTRIES in rows or METADATA in rows:
        if not {COUNTRIES, METADATA} <= rows.keys():
            raise DataError("更新区域目录需要 countries.json 与 countries_meta.txt")
        countries, metadata = (json.loads(cache.blob(rows[p]).read_bytes()) for p in (COUNTRIES, METADATA))
        catalog = build_catalog_snapshot(countries, metadata, baseline)
        catalog.pop("synced_at", None)
        catalog["sync_mode"] = "offline"
    (output / "catalog").mkdir()
    (output / REGIONS).write_bytes(canonical(catalog))
    return catalog


def _convert(source: Path, target: Path):
    try:
        subprocess.run([sys.executable, "-m", "fontTools.ttLib.woff2", "compress",
                        str(source), "--output-file", str(target)], check=True, stdout=sys.stderr)
    except subprocess.CalledProcessError as exc:
        raise DataError("字体转换失败，请在构建环境安装 fonttools[woff] 并确认上游字体格式") from exc
    if not target.is_file() or target.read_bytes()[:4] != b"wOF2":
        raise DataError("生成的 WOFF2 无效")


def _refresh_fonts(cache, rows, service, output):
    assets = output / "assets"
    assets.mkdir()
    for file in FONTS:
        shutil.copyfile(service / "assets" / file, assets / file)
    notes = []
    for name, (target, original_hash) in FACES.items():
        item = rows.get(name)
        if item is None:
            continue
        if item["sha256"] != original_hash:
            _convert(cache.blob(item), assets / target)
        notes.append(f"- {name} SHA-256 {item['sha256']} → {target} SHA-256 {digest(assets / target)}")
    if notes:
        with (assets / "FONT-NOTICES.md").open("a", encoding="utf8", newline="\n") as f:
            f.write("\n## 此次离线制品实际使用的字体\n\n" + "\n".join(notes) + "\n")
    return len(notes)


def prepare(cache: Store, service: Path, out: Path, pin: str | None = None):
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and fingerprint != pin:
        raise DataError("原料 SHA-256 与指定值不符")
    items = {COUNTRIES, METADATA, *FACES}
    rows = {i["path"]: i for i in decode_index(raw) if i["kind"] == "source" and i["path"] in items}
    if not rows or out.exists():
        raise DataError("缺少目录和字体原料，或输出目录已存在")
    cache.verify(list(rows.values()))
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as temp:
        folder = Path(temp) / "display"
        folder.mkdir()
        catalog = _refresh_catalog(cache, rows, service, folder)
        faces = _refresh_fonts(cache, rows, service, folder)
        record = {"revision": catalog["revision"], "source_index_sha256": fingerprint,
                  "source_files": {path: item["sha256"] for path, item in rows.items()},
                  "output_files": {path: digest(folder / path) for path in DISPLAY_DATA}}
        (folder / DISPLAY_SOURCES).write_bytes(canonical(record))
        if out.exists():
            raise DataError("输出目录已被占用")
        folder.rename(out)
        return {"sha256": fingerprint, "revision": catalog["revision"],
                "entries": len(catalog["entries"]), "fonts": faces}
