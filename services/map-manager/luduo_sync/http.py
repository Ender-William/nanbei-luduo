"""匿名传输层。只接受明确的上游，不转发用户凭证，不保存重定向的临时签名。"""
from __future__ import annotations

import http.client
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from time import monotonic as _now

from .store import MAX_OBJECT_BYTES, DataError, digest, linked

TIMEOUT = 30
BUFFER = 256 * 1024
SEGMENT = 4 * 1024**2
SEGMENT_TIME = 25
MAX_ATTEMPTS = 4
MAX_REDIRECTS = 6
REDIRECTS = {301, 302, 303, 307, 308}
GITHUB_ASSETS = {"release-assets.githubusercontent.com", "objects.githubusercontent.com"}
LOCAL = {"localhost", "127.0.0.1", "::1"}
RANGE = re.compile(r"bytes (\d+)-(\d+)/(\d+)", re.I)


@dataclass(frozen=True)
class Remote:
    size: int | None
    etag: str = ""
    modified: str = ""

    @property
    def validator(self) -> str:
        if self.etag.startswith('"') and self.etag.endswith('"'):
            return self.etag
        return self.modified

    def compare(self, local: dict) -> str:
        if self.size is not None and local["bytes"] != self.size:
            return "update"
        if self.etag and local.get("etag"):
            if self.etag != local["etag"]:
                return "update"
            if not self.etag.startswith("W/"):
                return "current"
        if self.modified and local.get("modified"):
            if self.modified != local["modified"]:
                return "update"
            if self.size is not None:
                return "current"
        return "unknown"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _Retryable(DataError):
    pass


def check_url(url: str, *, github_asset=False) -> urllib.parse.SplitResult:
    try:
        parsed = urllib.parse.urlsplit(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        _ = parsed.port
    except (ValueError, AttributeError, TypeError) as error:
        raise DataError("数据源地址无效") from error
    if (not host or "\\" in url or parsed.username is not None or parsed.fragment
            or any(ord(c) <= 32 or ord(c) >= 127 for c in url)
            or (parsed.query and not (github_asset and host in GITHUB_ASSETS))):
        raise DataError("匿名数据源地址不得包含凭证、参数或片段")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and host in LOCAL):
        raise DataError("远程数据源要求 HTTPS，本机回环地址允许 HTTP")
    if host == "tile.openstreetmap.org" or host.endswith(".tile.openstreetmap.org"):
        raise DataError("请使用公开区域提取文件")
    return parsed


def _redirect(origin, current: str, location: str) -> str:
    target = urllib.parse.urljoin(current, location)
    github = origin.hostname == "github.com"
    dest = check_url(target, github_asset=github)
    if (dest.scheme, dest.netloc) == (origin.scheme, origin.netloc):
        return target
    if github and dest.hostname in GITHUB_ASSETS and dest.port in (None, 443):
        return target
    raise DataError("拒绝跳转到其他数据源或不可信端口")


def _open(url: str, method: str, **headers):
    origin = check_url(url)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    # 上游代理可分别缓存 HEAD 和 GET。两类请求都重新验证，保留传输时的严格版本检查。
    headers.update({"Accept-Encoding": "identity", "User-Agent": "nanbei-luduo/data-sync",
                    "Cache-Control": "no-cache"})
    for _ in range(MAX_REDIRECTS + 1):
        request = urllib.request.Request(url, method=method, headers=headers)
        try:
            return opener.open(request, timeout=TIMEOUT)
        except urllib.error.HTTPError as exc:
            with exc:
                if exc.code in REDIRECTS and exc.headers.get("Location"):
                    url = _redirect(origin, url, exc.headers["Location"])
                    continue
                if exc.code in (408, 429, 500, 502, 503, 504):
                    raise _Retryable(f"上游暂时不可用 HTTP {exc.code}") from exc
                if method == "HEAD" and exc.code in (403, 405, 501):
                    return _open(url, "GET", Range="bytes=0-0")
                raise DataError(f"匿名请求失败 HTTP {exc.code}") from exc
        except (OSError, http.client.HTTPException) as exc:
            raise _Retryable(f"无法连接数据源 {origin.hostname}") from exc
    raise DataError("重定向次数超限")


def _header_number(text: str | None) -> int | None:
    if text is None:
        return None
    if not re.fullmatch(r"[0-9]{1,16}", text) or not 0 < int(text) <= MAX_OBJECT_BYTES:
        raise DataError("数据源返回的文件大小无效")
    return int(text)


def _describe(response, offset: int) -> Remote:
    headers = response.headers
    if headers.get("Content-Encoding", "identity").lower() != "identity":
        raise DataError("下载内容不允许自动压缩")
    size = _header_number(headers.get("Content-Length"))
    if response.status == 206:
        match = RANGE.fullmatch(headers.get("Content-Range", ""))
        if not match:
            raise DataError("缺少正确的续传区间")
        first, last, total = (_header_number(n) if n != "0" else 0 for n in match.groups())
        if first != offset or last < first or last >= total:
            raise DataError("上游返回的续传区间错误")
        if size is not None and last - first + 1 != size:
            raise DataError("续传长度与区间不一致")
        size = total
    elif response.status != 200 or headers.get("Content-Range"):
        raise DataError("上游未返回文件")
    return Remote(size, headers.get("ETag", ""), headers.get("Last-Modified", ""))


def probe(url: str) -> Remote:
    for attempt in range(MAX_ATTEMPTS):
        try:
            with _open(url, "HEAD") as response:
                return _describe(response, 0)
        except _Retryable:
            if attempt + 1 == MAX_ATTEMPTS:
                raise
            time.sleep(0.5 * 2**attempt)


def fetch_bytes(url: str, limit: int) -> bytes:
    with _open(url, "GET") as response:
        info = _describe(response, 0)
        if response.status != 200 or (info.size and info.size > limit):
            raise DataError("清单响应无效或过大")
        try:
            data = response.read(limit + 1)
        except (OSError, http.client.HTTPException) as exc:
            raise DataError("读取清单失败") from exc
    if len(data) > limit or (info.size and len(data) != info.size):
        raise DataError("清单长度错误")
    return data


def _stream(response, part: Path, max_bytes: int, append: bool, end: int | None, progress) -> int:
    started = _now()
    with part.open("ab" if append else "wb") as file:
        while True:
            try:
                block = response.read1(BUFFER)
            except (OSError, http.client.HTTPException) as exc:
                raise _Retryable("读取时连接中断") from exc
            if not block:
                return file.tell()
            if file.tell() + len(block) > max_bytes:
                raise DataError("响应超出预期文件大小")
            file.write(block)
            if progress:
                progress(file.tell(), max_bytes)
            if end is not None and file.tell() <= end and _now() - started > SEGMENT_TIME:
                return file.tell()


def _transfer(url: str, part: Path, expected: Remote, checksum: str, progress) -> Remote | None:
    offset = part.stat().st_size if part.exists() else 0
    resumable = bool(expected.validator or checksum)
    headers = {}
    segmented = bool(resumable and expected.size and expected.size > SEGMENT)
    if (offset or segmented) and resumable and (not expected.size or offset < expected.size):
        end = min(offset + SEGMENT, expected.size) - 1 if segmented else ""
        headers["Range"] = f"bytes={offset}-{end}"
        if expected.validator:
            headers["If-Range"] = expected.validator
    with _open(url, "GET", **headers) as response:
        info = _describe(response, offset if headers else 0)
        if info.size and expected.size and expected.size != info.size:
            raise DataError("数据源大小已变化，请重新检查更新")
        if expected.validator and expected.validator != info.validator and not checksum:
            raise DataError("数据源版本已变化，请重新检查更新")
        size = expected.size or info.size
        if response.status == 206 and not headers:
            raise DataError("未请求分段却收到部分内容")
        if segmented and response.status == 206:
            received_end = int(RANGE.fullmatch(response.headers["Content-Range"]).group(2))
            if received_end != end:
                raise DataError("响应区间与请求不一致")
        stop = end if segmented and response.status == 206 else None
        count = _stream(response, part, size or MAX_OBJECT_BYTES, response.status == 206, stop, progress)
        if stop is not None and offset < count < size:
            return None
        if not count or (size and count != size):
            raise _Retryable("文件传输不完整，已保留断点")
        return Remote(count, info.etag, info.modified)


def download(url: str, part: Path, expected: Remote, checksum: str = "", *, progress=None) -> Remote:
    """只有在检查通过后调用方才可以发布 part。进程中断后允许继续。"""
    if linked(part.parent) or linked(part):
        raise DataError("断点文件不允许符号链接")
    part.parent.mkdir(parents=True, exist_ok=True)
    if checksum and part.is_file() and part.stat().st_size == expected.size and digest(part) == checksum:
        return expected
    failures = 0
    while True:
        try:
            info = _transfer(url, part, expected, checksum, progress)
            if info is None:
                failures = 0
                continue
            break
        except _Retryable:
            failures += 1
            if failures == MAX_ATTEMPTS:
                raise
            time.sleep(0.5 * 2**(failures - 1))
    if checksum and digest(part) != checksum:
        part.unlink(missing_ok=True)
        raise DataError("下载内容的 SHA-256 不匹配")
    return info
