"""统一响应信封与错误体（D0-11，SP-03.2）。"""

from __future__ import annotations

from flask import g, has_request_context, jsonify


def ok(data=None, meta: dict | None = None, status: int = 200):
    """成功信封：{"data": ..., "meta": ...}。"""
    return jsonify({"data": data, "meta": meta}), status


def error(code: str, message: str, status: int, details: dict | None = None):
    """错误体：{"error": {"code", "message", "details"}}。"""
    safe_details = dict(details or {})
    if has_request_context():
        correlation_id = getattr(g, "correlation_id", "")
        if correlation_id:
            safe_details.setdefault("correlation_id", correlation_id)
    body = {
        "error": {
            "code": code,
            "message": message,
            "details": safe_details,
        }
    }
    return jsonify(body), status
