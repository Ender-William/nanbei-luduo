"""用户更新时段的纯函数判断，供自动检查和预约下载共用。"""

from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo


def is_within_update_window(
    policy: dict | None,
    now: datetime | None = None,
) -> bool:
    """判断当前时刻是否位于策略配置的本地时段内。"""
    if not policy:
        return True
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    timezone_name = str(policy.get("window_timezone") or "UTC")
    local = moment.astimezone(ZoneInfo(timezone_name))
    start = _minutes(str(policy.get("window_start") or "00:00"))
    end = _minutes(str(policy.get("window_end") or "23:59"))
    current = local.hour * 60 + local.minute
    if start == end:
        return True
    if start < end:
        return start <= current < end
    return current >= start or current < end


def _minutes(value: str) -> int:
    hour, minute = value.split(":")
    return int(hour) * 60 + int(minute)
