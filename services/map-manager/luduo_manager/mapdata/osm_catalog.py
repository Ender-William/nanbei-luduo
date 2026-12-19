"""OSM 远程数据源目录：以镜像实际文件为准生成可下载区域列表。

避免 Organic Maps 目录里有、OSM 镜像却没有的区域（或名称不一致）
导致用户点击下载后解析失败。列表缓存 6 小时，管理员可强制刷新。
"""

from __future__ import annotations

import json
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

OSM_EXTRACTS_ROOT = "https://download.openstreetmap.fr/extracts/"
CACHE_TTL_SECONDS = 6 * 3600
MAX_PAGES = 500
MAX_ENTRIES = 5000
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0 Safari/537.36"
)
_HREF = re.compile(r'href="([^"]+)"', re.I)
_LATEST = re.compile(r"/([^/]+)-latest\.osm\.pbf$")
_CONTINENT_GROUP = {
    "europe": "europe",
    "asia": "world",
    "africa": "world",
    "north-america": "world",
    "south-america": "world",
    "central-america": "world",
    "oceania": "world",
    "russia": "europe",
}


def _normalize(value: str) -> str:
    text = unicodedata.normalize("NFKD", value or "")
    text = text.encode("ascii", "ignore").decode().lower()
    text = text.replace("&", "and").replace("'", "")
    return re.sub(r"[^a-z0-9]+", "_", text).strip("_")


def _fetch_links(url: str) -> list[str]:
    request = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT}
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            html = response.read(4 * 1024 * 1024).decode("utf-8", "ignore")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return []
    links = []
    for href in _HREF.findall(html):
        if href.startswith(("?", "#", "javascript:", "mailto:")):
            continue
        absolute = urllib.parse.urljoin(url, href)
        if absolute.startswith(OSM_EXTRACTS_ROOT):
            links.append(absolute)
    return links


def _is_dir(url: str) -> bool:
    return url.endswith("/")


def _display_name(stem: str) -> str:
    return re.sub(r"[_-]+", " ", stem).strip().title()


def crawl_extracts() -> list[dict]:
    """抓取镜像目录中的 *-latest.osm.pbf，返回带下载地址的条目。"""
    root_links = _fetch_links(OSM_EXTRACTS_ROOT)
    continent_urls = [url for url in root_links if _is_dir(url)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        continent_links = list(pool.map(_fetch_links, continent_urls[:64]))
    subdir_urls: list[str] = []
    for links in continent_links:
        subdir_urls.extend(url for url in links if _is_dir(url))
    subdir_urls = list(dict.fromkeys(subdir_urls))[: MAX_PAGES - 64]
    with ThreadPoolExecutor(max_workers=8) as pool:
        subdir_links = list(pool.map(_fetch_links, subdir_urls))
    all_links = root_links + [
        link for links in continent_links for link in links
    ] + [link for links in subdir_links for link in links]
    entries: dict[str, dict] = {}
    for url in all_links:
        match = _LATEST.search(urllib.parse.urlparse(url).path)
        if match is None or url in entries:
            continue
        stem = match.group(1)
        path = urllib.parse.urlparse(url).path
        parts = [part for part in path.split("/") if part]
        depth = len(parts) - 2
        continent = parts[1] if len(parts) > 2 else ""
        entries[url] = {
            "osm_url": url,
            "name_en": _display_name(stem),
            "name": _display_name(stem),
            "level": (
                "global" if depth <= 0
                else "country" if depth == 1
                else "region"
            ),
            "continent": continent,
            "group": _CONTINENT_GROUP.get(continent, "world"),
            "path": path,
        }
    rows = list(entries.values())
    rows.sort(key=lambda row: (row["continent"], row["name_en"]))
    return rows[:MAX_ENTRIES]


def enrich_with_organic(rows: list[dict], regions: list[dict]) -> list[dict]:
    """用已有 Organic Maps 目录补充中文名/稳定代码；匹配不上则保留远程名。"""
    by_name: dict[str, dict] = {}
    for region in regions:
        for key in (region.get("name_en"), region.get("name")):
            normalized = _normalize(str(key or ""))
            if normalized and normalized not in by_name:
                by_name[normalized] = region
    for row in rows:
        match = by_name.get(_normalize(row["name_en"]))
        if match is None:
            fallback = row["path"].strip("/").replace("/", "_")
            fallback = re.sub(r"-latest\.osm\.pbf$", "", fallback)
            row["code"] = re.sub(r"[^A-Z0-9_]", "_", fallback.upper())[:32]
            continue
        row["code"] = match["code"]
        row["name"] = match["name"]
        row["name_en"] = match.get("name_en") or row["name_en"]
        row["level"] = match.get("level") or row["level"]
        row["parentCode"] = match.get("parentCode")
        row["group"] = match.get("group") or row["group"]
        row["referenceBytes"] = match.get("referenceBytes")
        row["organicMapsId"] = match.get("organicMapsId") or row["name_en"]
    for row in rows:
        row.setdefault("code", re.sub(
            r"[^A-Z0-9_]", "_", row["name_en"].upper()
        )[:32])
        row.setdefault("parentCode", None)
        row.setdefault("group", row.get("group", "world"))
        row.setdefault("referenceBytes", None)
        row.setdefault("organicMapsId", row["name_en"])
    return [row for row in rows if row.get("code")]


def load_remote_catalog(
    cache_path: Path,
    regions: list[dict],
    *,
    refresh: bool = False,
) -> dict:
    """读取缓存或刷新远程目录；返回 {entries, fetched_at, source}。"""
    now = time.time()
    if not refresh and cache_path.is_file():
        try:
            payload = json.loads(cache_path.read_text(encoding="utf-8"))
            if (
                isinstance(payload, dict)
                and now - float(payload.get("fetched_at") or 0)
                < CACHE_TTL_SECONDS
            ):
                return payload
        except (OSError, ValueError):
            pass
    rows = crawl_extracts()
    rows = enrich_with_organic(rows, regions)
    payload = {
        "entries": rows,
        "fetched_at": now,
        "source": OSM_EXTRACTS_ROOT,
    }
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
    except OSError:
        pass
    return payload
