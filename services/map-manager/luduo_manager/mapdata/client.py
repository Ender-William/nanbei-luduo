"""访问内部 map-data 矢量瓦片服务。

浏览器不得直接访问 map-data 容器；本客户端只允许读取标准 MVT，拒绝
图片响应和超出上限的载荷。
"""

from __future__ import annotations

import re
import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Callable

MAX_TILE_BYTES = 8 * 1024 * 1024
MAX_SEARCH_BYTES = 2 * 1024 * 1024
MAX_SPRITE_BYTES = 512 * 1024
MAX_FONT_BYTES = 2 * 1024 * 1024
MAX_FONT_MANIFEST_BYTES = 64 * 1024
MAX_FEATURE_BYTES = 256 * 1024
MAX_REGION_CATALOG_BYTES = 2 * 1024 * 1024
MAX_QUERY_LENGTH = 120
MAX_SEARCH_LIMIT = 50
MAX_ZOOM = 22
MVT_CONTENT_TYPE = "application/vnd.mapbox-vector-tile"
STYLE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
REGION_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$")
FONT_FILE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9.-]{0,127}\.woff2$")
VERSION_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
OpenUrl = Callable[..., object]


class MapDataError(ValueError):
    """map-data 请求参数或上游响应不合法/不可用。"""


class MapDataRequestError(MapDataError):
    """调用方传入的区域、样式或瓦片坐标不合法。"""


class MapDataUpstreamError(MapDataError):
    """map-data 地址、网络或响应不符合矢量瓦片契约。"""


class MapDataVersionError(MapDataError):
    """请求的包版本已过期，需要刷新包目录。"""


@dataclass(frozen=True)
class TilePayload:
    """已校验的矢量瓦片响应。"""

    body: bytes
    content_type: str
    etag: str | None = None


@dataclass(frozen=True)
class ResourcePayload:
    """已校验的样式/字形/图标资源响应。"""

    body: bytes
    content_type: str
    etag: str | None = None


def fetch_vector_tile(
    base_url: str,
    *,
    region: str,
    style: str,
    z: int,
    x: int,
    y: int,
    version: str | None = None,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> TilePayload:
    """从内部服务读取一张 MVT 瓦片。"""
    endpoint = _endpoint(
        base_url, region, style, z, x, y, version=version,
    )
    request = urllib.request.Request(
        endpoint,
        headers={"Accept": MVT_CONTENT_TYPE},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != MVT_CONTENT_TYPE:
                raise MapDataUpstreamError("map-data 返回的不是矢量瓦片")
            body = response.read(MAX_TILE_BYTES + 1)
            etag = _header(response, "ETag")
    except urllib.error.HTTPError as error:
        if error.code == 409:
            raise MapDataVersionError("地图包版本已更新") from error
        raise MapDataUpstreamError(
            f"地图数据服务返回 HTTP {error.code}"
        ) from error
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地矢量地图数据服务不可用") from error
    if len(body) > MAX_TILE_BYTES:
        raise MapDataUpstreamError("矢量瓦片超过体积上限")
    if not body:
        raise MapDataUpstreamError("矢量瓦片为空")
    return TilePayload(body=body, content_type=content_type, etag=etag)


def search_package(
    base_url: str,
    *,
    query: str = "",
    category: str = "",
    limit: int = 10,
    bbox: str = "",
    lon: float | None = None,
    lat: float | None = None,
    sort: str = "",
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> dict:
    """查询已安装区域包的本地检索索引。"""
    text = str(query or "").strip()
    wanted_category = str(category or "").strip()
    if len(text) > MAX_QUERY_LENGTH:
        raise MapDataRequestError("搜索词不能超过 120 个字符")
    if not text and not wanted_category:
        raise MapDataRequestError("搜索词或类别不能同时为空")
    if not re.fullmatch(r"[a-z0-9_-]{0,64}", wanted_category):
        raise MapDataRequestError("地图类别不合法")
    normalized_limit = _search_limit(limit)
    normalized_bbox = _search_bbox(bbox)
    normalized_center = _search_center(lon, lat)
    normalized_sort = str(sort or "").strip()
    if normalized_sort not in {"", "relevance", "distance"}:
        raise MapDataRequestError("地图排序方式不合法")
    endpoint = _internal_endpoint(base_url)
    params = {
        "q": text,
        "category": wanted_category,
        "limit": normalized_limit,
    }
    if normalized_bbox:
        params["bbox"] = normalized_bbox
    if normalized_center:
        params["lon"], params["lat"] = normalized_center
    if normalized_sort:
        params["sort"] = normalized_sort
    url = f"{endpoint}/v1/search?{urllib.parse.urlencode(params)}"
    request = urllib.request.Request(
        url,
        headers={"Accept": "application/json"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "application/json":
                raise MapDataUpstreamError("地图检索返回的不是 JSON")
            body = response.read(MAX_SEARCH_BYTES + 1)
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地地图检索服务不可用") from error
    if len(body) > MAX_SEARCH_BYTES:
        raise MapDataUpstreamError("地图检索响应超过上限")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise MapDataUpstreamError("地图检索响应不是合法 JSON") from error
    results = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(results, list):
        raise MapDataUpstreamError("地图检索响应缺少 results")
    return {
        "provider": str(payload.get("provider") or "local-package"),
        "region": str(payload.get("scope") or "all"),
        "index_version": str(payload.get("index_version") or ""),
        "results": [
            normalized
            for row in results
            if (normalized := _normalize_place(row)) is not None
        ],
    }


def fetch_map_sprite(
    base_url: str,
    *,
    style: str,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> ResourcePayload:
    """读取内置图标 sprite；只接受 SVG 图标资源，不接受地图图片。"""
    if not STYLE_PATTERN.fullmatch(str(style or "")):
        raise MapDataRequestError("地图样式不合法")
    endpoint = _internal_endpoint(base_url)
    request = urllib.request.Request(
        f"{endpoint}/v1/sprite/{urllib.parse.quote(style)}.svg",
        headers={"Accept": "image/svg+xml"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "image/svg+xml":
                raise MapDataUpstreamError("map-data 返回的不是 SVG 图标资源")
            body = response.read(MAX_SPRITE_BYTES + 1)
            etag = _header(response, "ETag")
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地地图图标服务不可用") from error
    if len(body) > MAX_SPRITE_BYTES:
        raise MapDataUpstreamError("地图图标资源超过体积上限")
    if not body.startswith(b"<svg"):
        raise MapDataUpstreamError("地图图标资源不是合法 SVG")
    return ResourcePayload(
        body=body,
        content_type=content_type,
        etag=etag,
    )


def fetch_map_font_manifest(
    base_url: str,
    *,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> dict:
    """读取浏览器字形字体清单并校验 WOFF2 文件名。"""
    endpoint = _internal_endpoint(base_url)
    request = urllib.request.Request(
        f"{endpoint}/v1/fonts/manifest.json",
        headers={"Accept": "application/json"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "application/json":
                raise MapDataUpstreamError("地图字体清单不是 JSON")
            body = response.read(MAX_FONT_MANIFEST_BYTES + 1)
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地地图字体服务不可用") from error
    if len(body) > MAX_FONT_MANIFEST_BYTES:
        raise MapDataUpstreamError("地图字体清单超过上限")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise MapDataUpstreamError("地图字体清单不是合法 JSON") from error
    faces = payload.get("faces") if isinstance(payload, dict) else None
    if not isinstance(faces, list) or not faces:
        raise MapDataUpstreamError("地图字体清单缺少 faces")
    normalized = []
    for face in faces:
        file = str(face.get("file") or "") if isinstance(face, dict) else ""
        if not FONT_FILE_PATTERN.fullmatch(file):
            raise MapDataUpstreamError("地图字体文件不合法")
        normalized.append({
            "file": file,
            "weight": int(face.get("weight") or 400),
            "style": str(face.get("style") or "normal"),
            "unicode_range": str(face.get("unicode_range") or ""),
        })
    return {
        "family": str(payload.get("family") or "").strip(),
        "version": str(payload.get("version") or ""),
        "license": str(payload.get("license") or ""),
        "faces": normalized,
    }


def fetch_map_font(
    base_url: str,
    *,
    file: str,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> ResourcePayload:
    """读取 WOFF2 字形资源；浏览器负责字形栅格化。"""
    if not FONT_FILE_PATTERN.fullmatch(str(file or "")):
        raise MapDataRequestError("地图字体文件不合法")
    endpoint = _internal_endpoint(base_url)
    request = urllib.request.Request(
        f"{endpoint}/v1/fonts/{urllib.parse.quote(file)}",
        headers={"Accept": "font/woff2"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "font/woff2":
                raise MapDataUpstreamError("map-data 返回的不是 WOFF2 字体")
            body = response.read(MAX_FONT_BYTES + 1)
            etag = _header(response, "ETag")
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地地图字体服务不可用") from error
    if len(body) > MAX_FONT_BYTES:
        raise MapDataUpstreamError("地图字体资源超过体积上限")
    if not body.startswith(b"wOF2"):
        raise MapDataUpstreamError("地图字体资源不是合法 WOFF2")
    return ResourcePayload(
        body=body,
        content_type=content_type,
        etag=etag,
    )


def fetch_package_feature(
    base_url: str,
    *,
    z: int,
    lon: float,
    lat: float,
    tolerance: float = 8,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> dict:
    """从内部 map-data 读取本地要素详情，不回退到 provider。"""
    _validate_tile(int(z), 0, 0)
    center = _search_center(float(lon), float(lat))
    if center is None:
        raise MapDataRequestError("地图要素坐标不合法")
    normalized_tolerance = float(tolerance)
    if not 0 <= normalized_tolerance <= 64:
        raise MapDataRequestError("地图要素容差必须在 0..64 之间")
    endpoint = _internal_endpoint(base_url)
    params = urllib.parse.urlencode({
        "z": int(z),
        "lon": center[0],
        "lat": center[1],
        "tolerance": normalized_tolerance,
    })
    request = urllib.request.Request(
        f"{endpoint}/v1/feature?{params}",
        headers={"Accept": "application/json"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "application/json":
                raise MapDataUpstreamError("地图要素响应不是 JSON")
            body = response.read(MAX_FEATURE_BYTES + 1)
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地地图要素服务不可用") from error
    if len(body) > MAX_FEATURE_BYTES:
        raise MapDataUpstreamError("地图要素响应超过上限")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise MapDataUpstreamError("地图要素响应不是合法 JSON") from error
    if not isinstance(payload, dict) or "feature" not in payload:
        raise MapDataUpstreamError("地图要素响应缺少 feature")
    return payload


def fetch_region_catalog(
    base_url: str,
    *,
    timeout: float = 3,
    opener: OpenUrl | None = None,
) -> dict:
    """读取 map-data 的 Organic Maps 区域元数据，不读取地图包本体。"""
    endpoint = _internal_endpoint(base_url)
    request = urllib.request.Request(
        f"{endpoint}/v1/catalog/regions",
        headers={"Accept": "application/json"},
    )
    open_url = opener or urllib.request.urlopen
    try:
        with open_url(request, timeout=timeout) as response:
            content_type = str(
                getattr(response, "headers", {}).get("Content-Type", "")
            ).split(";", 1)[0].strip().lower()
            if content_type != "application/json":
                raise MapDataUpstreamError("区域目录响应不是 JSON")
            body = response.read(MAX_REGION_CATALOG_BYTES + 1)
    except MapDataError:
        raise
    except (urllib.error.URLError, OSError, TimeoutError) as error:
        raise MapDataUpstreamError("本地区域目录服务不可用") from error
    if len(body) > MAX_REGION_CATALOG_BYTES:
        raise MapDataUpstreamError("区域目录响应超过上限")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise MapDataUpstreamError("区域目录响应不是合法 JSON") from error
    if not isinstance(payload, dict) or not isinstance(
        payload.get("entries"), list
    ):
        raise MapDataUpstreamError("区域目录响应缺少 entries")
    return payload


def _endpoint(
    base_url: str,
    region: str,
    style: str,
    z: int,
    x: int,
    y: int,
    *,
    version: str | None = None,
) -> str:
    text = str(base_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise MapDataUpstreamError("MAP_DATA_URL 配置不合法")
    if not REGION_PATTERN.fullmatch(str(region or "")):
        raise MapDataRequestError("地图区域代码不合法")
    if not STYLE_PATTERN.fullmatch(str(style or "")):
        raise MapDataRequestError("地图样式不合法")
    _validate_tile(z, x, y)
    endpoint = (
        f"{text}/v1/packages/{urllib.parse.quote(region)}/tiles/"
        f"{style}/{z}/{x}/{y}.mvt"
    )
    if version is not None and str(version).strip():
        normalized = str(version).strip()
        if not VERSION_PATTERN.fullmatch(normalized):
            raise MapDataRequestError("地图包版本不合法")
        endpoint += "?" + urllib.parse.urlencode({"v": normalized})
    return endpoint


def _internal_endpoint(base_url: str) -> str:
    text = str(base_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise MapDataUpstreamError("MAP_DATA_URL 配置不合法")
    return text


def _search_limit(value: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError) as error:
        raise MapDataRequestError("搜索结果数量不合法") from error
    if not 1 <= parsed <= MAX_SEARCH_LIMIT:
        raise MapDataRequestError(
            f"搜索结果数量必须在 1..{MAX_SEARCH_LIMIT} 之间"
        )
    return parsed


def _search_bbox(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    parts = text.split(",")
    if len(parts) != 4:
        raise MapDataRequestError("地图检索 bbox 不合法")
    try:
        numbers = [float(part) for part in parts]
    except ValueError as error:
        raise MapDataRequestError("地图检索 bbox 不合法") from error
    min_lon, min_lat, max_lon, max_lat = numbers
    if not (
        -180 <= min_lon <= max_lon <= 180
        and -90 <= min_lat <= max_lat <= 90
    ):
        raise MapDataRequestError("地图检索 bbox 不合法")
    return ",".join(f"{number:g}" for number in numbers)


def _search_center(lon: float | None, lat: float | None):
    if lon is None and lat is None:
        return None
    if lon is None or lat is None:
        raise MapDataRequestError("地图检索中心点不合法")
    try:
        center_lon = float(lon)
        center_lat = float(lat)
    except (TypeError, ValueError) as error:
        raise MapDataRequestError("地图检索中心点不合法") from error
    if not (-180 <= center_lon <= 180 and -90 <= center_lat <= 90):
        raise MapDataRequestError("地图检索中心点不合法")
    return center_lon, center_lat


def _normalize_place(row) -> dict | None:
    if not isinstance(row, dict):
        return None
    name = str(row.get("name") or "").strip()
    if not name:
        return None
    try:
        lon = float(row.get("lon"))
        lat = float(row.get("lat"))
    except (TypeError, ValueError):
        return None
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        return None
    return {
        "id": str(row.get("id") or ""),
        "name": name,
        "category": str(row.get("category") or ""),
        "address": str(row.get("address") or ""),
        "lon": lon,
        "lat": lat,
        "layer": str(row.get("layer") or ""),
        "source_class": str(row.get("source_class") or ""),
        "region_code": str(row.get("region_code") or ""),
        "region_name": str(row.get("region_name") or ""),
        "distance_km": (
            float(row["distance_km"])
            if isinstance(row.get("distance_km"), (int, float))
            else None
        ),
    }


def _validate_tile(z: int, x: int, y: int) -> None:
    if not 0 <= z <= MAX_ZOOM:
        raise MapDataRequestError("瓦片 zoom 不合法")
    count = 1 << z
    if not 0 <= x < count or not 0 <= y < count:
        raise MapDataRequestError("瓦片坐标不合法")


def _header(response, name: str) -> str | None:
    headers = getattr(response, "headers", {})
    value = headers.get(name) if hasattr(headers, "get") else None
    return str(value) if value else None
