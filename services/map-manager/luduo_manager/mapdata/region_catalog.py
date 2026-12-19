"""Organic Maps 全球区域目录同步、校验与数据库快照。

同步只读取官方仓库中的区域元数据，不下载地图包。运行期快照保存于
``system_settings``；任何失败或损坏都回退到 map-data 内置目录。
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Callable

from sqlalchemy.orm import Session

from luduo_manager.models import SystemSetting

logger = logging.getLogger("pseudos.mapdata.region_catalog")

CATALOG_SNAPSHOT_KEY = "map.region_catalog_snapshot"
OFFICIAL_COUNTRIES_URL = (
    "https://api.github.com/repos/organicmaps/organicmaps/"
    "contents/data/countries.json?ref=master"
)
OFFICIAL_METADATA_URL = (
    "https://api.github.com/repos/organicmaps/organicmaps/"
    "contents/data/countries_meta.txt?ref=master"
)
MAX_CATALOG_SOURCE_BYTES = 2 * 1024 * 1024
MAX_API_WIRE_BYTES = 4 * 1024 * 1024
MAX_CATALOG_ENTRIES = 5000
API_TIMEOUT_SECONDS = 15
CODE_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9._:-]{0,31}$")
ISO2_PATTERN = re.compile(r"^[A-Z]{2}$")
LEVELS = {"global", "country", "region", "province"}
GROUPS = {"global", "greater-china", "europe", "world"}
GREATER_CHINA = {"CN", "HK", "MO", "TW"}

JsonFetcher = Callable[[str], dict]


class RegionCatalogError(ValueError):
    """官方目录、缓存快照或同步结果不符合契约。"""


def fetch_official_catalog(
    fetch_json: JsonFetcher | None = None,
) -> tuple[dict, dict]:
    """读取并解码官方 countries.json 与 countries_meta.txt。"""
    reader = fetch_json or _fetch_json
    countries = _decode_github_file(
        reader(OFFICIAL_COUNTRIES_URL),
        "countries.json",
    )
    metadata = _decode_github_file(
        reader(OFFICIAL_METADATA_URL),
        "countries_meta.txt",
    )
    return countries, metadata


def build_catalog_snapshot(
    countries: dict,
    metadata: dict,
    baseline: dict,
    *,
    synced_at: str | None = None,
) -> dict:
    """把官方树合并为稳定、可下发且不含地图包正文的目录快照。"""
    _validate_source_documents(countries, metadata, baseline)
    baseline_by_code = {
        str(row.get("code")): row
        for row in baseline["entries"]
        if isinstance(row, dict) and row.get("code")
    }
    baseline_by_id: dict[str, list[dict]] = {}
    for row in baseline["entries"]:
        if not isinstance(row, dict) or not row.get("organicMapsId"):
            continue
        item = dict(row)
        parent = baseline_by_code.get(str(row.get("parentCode") or ""))
        item["_parentOrganicId"] = (
            parent.get("organicMapsId") if parent else None
        )
        baseline_by_id.setdefault(
            str(row["organicMapsId"]),
            [],
        ).append(item)
    builder = _CatalogBuilder(metadata, baseline_by_id)
    builder.add_groups(countries["g"])
    snapshot = {
        "source": "Organic Maps GitHub countries.json / countries_meta.txt",
        "revision": countries["v"],
        "attribution": (
            "Organic Maps region metadata only; "
            "no map packages included"
        ),
        "sync_mode": "official",
        "synced_at": synced_at or datetime.now(timezone.utc).isoformat(),
        "entries": builder.entries,
    }
    _validate_snapshot(snapshot)
    return snapshot


def sync_region_catalog(
    session: Session,
    baseline: dict,
    *,
    fetch_json: JsonFetcher | None = None,
    now: datetime | None = None,
) -> dict:
    """同步官方目录并原子写入数据库快照。"""
    countries, metadata = fetch_official_catalog(fetch_json)
    moment = now or datetime.now(timezone.utc)
    snapshot = build_catalog_snapshot(
        countries,
        metadata,
        baseline,
        synced_at=moment.isoformat(),
    )
    save_catalog_snapshot(session, snapshot)
    return snapshot


def load_catalog_snapshot(session: Session, baseline: dict) -> dict:
    """优先返回有效同步快照；缺失或损坏时回退内置目录。"""
    row = session.get(SystemSetting, CATALOG_SNAPSHOT_KEY)
    if row is None:
        return baseline
    try:
        _validate_snapshot(row.value)
        return row.value
    except (RegionCatalogError, TypeError):
        logger.warning("区域目录快照损坏，已回退内置目录")
        return baseline


def save_catalog_snapshot(session: Session, snapshot: dict) -> dict:
    """校验并覆盖目录快照；调用方负责提交事务。"""
    _validate_snapshot(snapshot)
    row = session.get(SystemSetting, CATALOG_SNAPSHOT_KEY)
    if row is None:
        session.add(SystemSetting(
            key=CATALOG_SNAPSHOT_KEY,
            value=snapshot,
        ))
    else:
        row.value = snapshot
    session.flush()
    return snapshot


def reset_catalog_snapshot(session: Session) -> bool:
    """删除同步快照，使目录恢复为 map-data 内置基线。"""
    row = session.get(SystemSetting, CATALOG_SNAPSHOT_KEY)
    if row is None:
        return False
    session.delete(row)
    session.flush()
    return True


class _CatalogBuilder:
    """递归转换官方 ORM 无关字典树，保留已有机码与本地化名称。"""

    def __init__(
        self,
        metadata: dict,
        baseline_by_id: dict[str, list[dict]],
    ) -> None:
        self.metadata = metadata
        self.baseline_by_id = baseline_by_id
        self.entries: list[dict] = []
        self.used_codes: set[str] = set()

    def add_groups(self, groups: list) -> None:
        for node in groups:
            if not isinstance(node, dict):
                continue
            organic_id = str(node.get("id") or "").strip()
            if organic_id == "World":
                self._add(root=True, node=node, parent=None)
            elif organic_id and organic_id != "WorldCoasts":
                self._add(root=True, node=node, parent=None)

    def _add(
        self,
        root: bool,
        node: dict,
        parent: dict | None,
    ) -> dict:
        organic_id = str(node.get("id") or "").strip()
        existing = _select_existing(
            self.baseline_by_id.get(organic_id, []),
            parent,
        )
        alpha2 = _alpha2(self.metadata, organic_id, root)
        group = _group(existing, parent, alpha2)
        code = _entry_code(
            existing,
            parent,
            organic_id,
            alpha2,
            self.used_codes,
        )
        entry = _entry(
            node=node,
            parent=parent,
            existing=existing,
            code=code,
            root=root,
            group=group,
        )
        self._append(entry)
        for child in node.get("g") or []:
            if isinstance(child, dict) and child.get("id"):
                self._add(root=False, node=child, parent=entry)
        return entry

    def _append(self, entry: dict) -> None:
        if len(self.entries) >= MAX_CATALOG_ENTRIES:
            raise RegionCatalogError("官方区域目录条目超过上限")
        code = entry["code"]
        if code in self.used_codes:
            raise RegionCatalogError(f"区域代码重复：{code}")
        self.used_codes.add(code)
        self.entries.append(entry)


def _entry(
    *,
    node: dict,
    parent: dict | None,
    existing: dict,
    code: str,
    root: bool,
    group: str,
) -> dict:
    organic_id = str(node["id"]).strip()
    name_en = str(existing.get("name_en") or _display_name(
        organic_id,
        parent,
    )).strip()
    level = (
        "global"
        if organic_id == "World"
        else str(existing.get("level") or _level(parent))
    )
    return {
        "code": code,
        "name": str(existing.get("name") or name_en),
        "name_en": name_en,
        "level": level,
        "parentCode": (
            None if parent is None else str(parent["code"])
        ),
        "group": group,
        "organicMapsId": organic_id,
        "referenceBytes": _reference_bytes(node.get("s")),
    }


def _select_existing(
    candidates: list[dict],
    parent: dict | None,
) -> dict:
    if not candidates:
        return {}
    if parent is not None:
        parent_id = str(parent.get("organicMapsId") or "")
        for candidate in candidates:
            if candidate.get("_parentOrganicId") == parent_id:
                return candidate
    else:
        for candidate in candidates:
            if not candidate.get("parentCode"):
                return candidate
    return candidates[0]


def _entry_code(
    existing: dict,
    parent: dict | None,
    organic_id: str,
    alpha2: str,
    used: set[str],
) -> str:
    candidate = str(existing.get("code") or "").strip()
    if not CODE_PATTERN.fullmatch(candidate):
        candidate = _generated_code(parent, organic_id, alpha2)
    if candidate not in used:
        return candidate
    return _stable_collision_code(candidate, organic_id, used)


def _generated_code(
    parent: dict | None,
    organic_id: str,
    alpha2: str,
) -> str:
    normalized = _normalize_code(organic_id)
    if parent is None:
        candidate = alpha2 or f"OM_{normalized[:8]}"
    elif re.match(r"^[A-Z]{2}_", normalized):
        candidate = normalized
    else:
        candidate = f"{parent['code']}_{normalized}"
    return _fit_code(candidate, organic_id)


def _stable_collision_code(
    base: str,
    organic_id: str,
    used: set[str],
) -> str:
    digest = hashlib.sha1(organic_id.encode("utf-8")).hexdigest()[:8].upper()
    candidate = _fit_code(f"{base[:23]}{digest}", organic_id)
    if candidate in used:
        raise RegionCatalogError(f"无法生成唯一区域代码：{organic_id}")
    return candidate


def _fit_code(candidate: str, organic_id: str) -> str:
    candidate = _normalize_code(candidate)
    if CODE_PATTERN.fullmatch(candidate):
        return candidate
    digest = hashlib.sha1(organic_id.encode("utf-8")).hexdigest()[:8].upper()
    trimmed = candidate[:23].rstrip("._:-") or "OM"
    code = f"{trimmed}{digest}"
    if not CODE_PATTERN.fullmatch(code):
        raise RegionCatalogError(f"无法生成区域代码：{organic_id}")
    return code


def _normalize_code(value: str) -> str:
    normalized = re.sub(r"[^A-Za-z0-9._:-]+", "_", str(value))
    return normalized.strip("._:-").upper()


def _display_name(organic_id: str, parent: dict | None) -> str:
    name = organic_id
    if re.match(r"^[A-Za-z]{2}_", name):
        name = name[3:]
    name = name.replace("_", " ")
    return re.sub(r"\s+", " ", name).strip()


def _alpha2(metadata: dict, organic_id: str, root: bool) -> str:
    value = metadata.get(organic_id) if root else None
    iso = value.get("iso3166-1") if isinstance(value, dict) else None
    alpha2 = str(
        iso.get("alpha-2") if isinstance(iso, dict) else ""
    ).strip().upper()
    return alpha2 if ISO2_PATTERN.fullmatch(alpha2) else ""


def _group(existing: dict, parent: dict | None, alpha2: str) -> str:
    value = str(existing.get("group") or "").strip()
    if value in GROUPS:
        return value
    if parent is not None:
        return str(parent["group"])
    if alpha2 in GREATER_CHINA:
        return "greater-china"
    return "world"


def _level(parent: dict | None) -> str:
    if parent is None:
        return "country"
    if parent["level"] == "country":
        return "region"
    return "province"


def _reference_bytes(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    return None


def _validate_source_documents(
    countries: dict,
    metadata: dict,
    baseline: dict,
) -> None:
    if not isinstance(countries, dict):
        raise RegionCatalogError("countries.json 不是对象")
    if not isinstance(metadata, dict):
        raise RegionCatalogError("countries_meta.txt 不是对象")
    if countries.get("id") != "Countries":
        raise RegionCatalogError("countries.json 根标识不合法")
    if not isinstance(countries.get("v"), int) or countries["v"] <= 0:
        raise RegionCatalogError("countries.json revision 不合法")
    if not isinstance(countries.get("g"), list):
        raise RegionCatalogError("countries.json 缺少区域树")
    if not isinstance(baseline, dict) or not isinstance(
        baseline.get("entries"),
        list,
    ):
        raise RegionCatalogError("内置区域目录不合法")


def _validate_snapshot(snapshot) -> None:
    if not isinstance(snapshot, dict):
        raise RegionCatalogError("区域目录快照不是对象")
    revision = snapshot.get("revision")
    if not isinstance(revision, int) or revision <= 0:
        raise RegionCatalogError("区域目录 revision 不合法")
    entries = snapshot.get("entries")
    if not isinstance(entries, list) or not entries:
        raise RegionCatalogError("区域目录缺少 entries")
    if len(entries) > MAX_CATALOG_ENTRIES:
        raise RegionCatalogError("区域目录条目超过上限")
    codes = {
        str(row.get("code") or "")
        for row in entries
        if isinstance(row, dict)
    }
    if "" in codes or len(codes) != len(entries):
        raise RegionCatalogError("区域目录代码为空或重复")
    for row in entries:
        _validate_entry(row, codes)


def _validate_entry(row: dict, codes: set[str]) -> None:
    if not isinstance(row, dict):
        raise RegionCatalogError("区域目录条目不是对象")
    code = str(row.get("code") or "")
    if not CODE_PATTERN.fullmatch(code):
        raise RegionCatalogError(f"区域代码不合法：{code}")
    if not str(row.get("name") or "").strip():
        raise RegionCatalogError(f"区域名称缺失：{code}")
    if row.get("level") not in LEVELS or row.get("group") not in GROUPS:
        raise RegionCatalogError(f"区域层级或分组不合法：{code}")
    parent = str(row.get("parentCode") or "")
    if parent and parent not in codes:
        raise RegionCatalogError(f"父级区域缺失：{code}")
    size = row.get("referenceBytes")
    if size is not None and (
        isinstance(size, bool) or not isinstance(size, int) or size < 0
    ):
        raise RegionCatalogError(f"参考体积不合法：{code}")


def _decode_github_file(payload: dict, label: str) -> dict:
    if not isinstance(payload, dict) or payload.get("type") != "file":
        raise RegionCatalogError(f"{label} 官方响应不是文件")
    size = payload.get("size")
    if not isinstance(size, int) or size < 0:
        raise RegionCatalogError(f"{label} 官方响应缺少体积")
    if size > MAX_CATALOG_SOURCE_BYTES:
        raise RegionCatalogError(f"{label} 超过元数据体积上限")
    if payload.get("encoding") != "base64":
        raise RegionCatalogError(f"{label} 编码不受支持")
    content = re.sub(
        r"\s+",
        "",
        str(payload.get("content") or ""),
    )
    if not content:
        raise RegionCatalogError(f"{label} 内容为空")
    try:
        body = base64.b64decode(content, validate=True)
        parsed = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RegionCatalogError(f"{label} 不是合法 JSON") from error
    if len(body) > MAX_CATALOG_SOURCE_BYTES:
        raise RegionCatalogError(f"{label} 超过元数据体积上限")
    if not isinstance(parsed, dict):
        raise RegionCatalogError(f"{label} 顶层不是对象")
    return parsed


def _fetch_json(url: str) -> dict:
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "Pseudos-Region-Catalog/1.0",
        },
    )
    try:
        with urllib.request.urlopen(  # noqa: S310 - URL 为固定官方常量
            request,
            timeout=API_TIMEOUT_SECONDS,
        ) as response:
            body = response.read(MAX_API_WIRE_BYTES + 1)
            status = response.status
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise RegionCatalogError("Organic Maps 官方目录请求失败") from error
    if status != 200:
        raise RegionCatalogError(f"Organic Maps 官方目录返回 HTTP {status}")
    if len(body) > MAX_API_WIRE_BYTES:
        raise RegionCatalogError("Organic Maps 官方目录响应超过上限")
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RegionCatalogError("Organic Maps 官方目录响应不是 JSON") from error
    if not isinstance(payload, dict):
        raise RegionCatalogError("Organic Maps 官方目录响应不是对象")
    return payload
