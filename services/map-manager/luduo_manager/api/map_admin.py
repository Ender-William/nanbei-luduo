"""地图主机级资源的管理员权限检查。"""

from __future__ import annotations

from flask import g


def admin_actor() -> str | None:
    """返回管理员用户名；API Key 或普通用户不得管理主机地图资源。"""
    user = getattr(g, "current_user", None)
    if user is None or str(getattr(user, "role", "")) != "admin":
        return None
    return str(getattr(user, "username", "") or "admin")
