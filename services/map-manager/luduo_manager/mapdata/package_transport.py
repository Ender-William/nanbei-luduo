"""成品源的匿名 HTTP(S) 访问。禁用系统代理和 Cookie，只跟随同一来源的重定向。"""
from __future__ import annotations

import urllib.request
from urllib.parse import urlsplit

OSM_TILE_HOST = "tile.openstreetmap.org"
LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def origin(url: str):
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except (ValueError, AttributeError, TypeError) as exc:
        raise ValueError("成品来源地址格式错误") from exc
    if (parsed.scheme not in {"http", "https"} or not host or "\\" in url
            or parsed.username is not None or parsed.fragment
            or any(ord(c) <= 32 or ord(c) >= 127 for c in url)):
        raise ValueError("地图包来源必须是有效的 HTTP(S) 地址")
    if parsed.scheme == "http" and host not in LOOPBACK:
        raise ValueError("远程地图包来源必须使用 HTTPS")
    if host == OSM_TILE_HOST or host.endswith(f".{OSM_TILE_HOST}"):
        raise ValueError("不得从 OSM 志愿瓦片服务器批量拉取地图包")
    return parsed.scheme, host, port


class _SameOrigin(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        try:
            if origin(req.full_url) != origin(newurl):
                raise ValueError("成品源禁止跨站点重定向")
        except ValueError:
            fp.close()
            raise
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected and req.get_method() == "HEAD":
            redirected.method = "HEAD"
        return redirected


def response(url: str, method: str, timeout: int, **headers):
    origin(url)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _SameOrigin())
    headers.update({"User-Agent": "nanbei-luduo/package-sync", "Accept-Encoding": "identity",
                    "Cache-Control": "no-cache"})
    request = urllib.request.Request(url, method=method, headers=headers)
    stream = opener.open(request, timeout=timeout)
    if stream.headers.get("Content-Encoding", "identity").lower() != "identity":
        stream.close()
        raise ValueError("地图包响应禁止附加内容编码")
    return stream
