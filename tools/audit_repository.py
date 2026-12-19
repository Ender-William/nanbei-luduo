"""检查可交付的源码、依赖锁和文档。支持未提交、暂存和提交后的独立快照。"""
from __future__ import annotations

import argparse
import hashlib
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit

MAX_SOURCE_BYTES = 8 * 1024 * 1024
SOURCE_TYPES = frozenset({
    ".md", ".txt", ".ts", ".tsx", ".py", ".js", ".mjs", ".html", ".css",
    ".yml", ".yaml", ".toml", ".sh", ".ps1", ".lock", ".conf",
})
SOURCE_NAMES = {"LICENSE", "Dockerfile", ".gitignore", ".dockerignore", ".gitattributes",
                "Dockerfile.offline", "builder.Dockerfile", "builder.Dockerfile.dockerignore"}
CONFIG_NAMES = {"package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json"}
CATALOG = "services/map-data/catalog/organic-maps-regions.json"
FONT_DIR = PurePosixPath("services/map-data/assets")
# 文档截图、界面字体和名称目录须同时匹配已核验的路径与内容。运行资源在仓库外更新。
BASELINE = {
    "docs/screenshots/antibes-cycling.png": "fda8b72f5820210a59d6f6b6a6be59f9ca3d0ab5c5238bd6dd0c3adc970f8e2f",
    "docs/screenshots/eze-terrain.png": "82ea64f6d8abdab7758156759769eb4f7315014b96f640c33f73e1bc07598139",
    "docs/screenshots/grasse-coverage.png": "78630d4128933d9f881cab217afb5f23e5f0aaaa825a097ec320c5ff2322fb24",
    "docs/screenshots/monaco-beausoleil.png": "98e0628341ffb54b16ae865a684035dc02d180fdfa7103bd2b7452c5e5be482f",
    "docs/screenshots/monaco-search.png": "4c0a9ffadb5f561a73bdfadb91c7b4421d71a3c122dce45a3946cd6729876b82",
    "docs/screenshots/nice-transit.png": "54520dbcdbc61a45a72da98ce7ed1841906a4cf038023358ce2ed103d2bc8170",
    CATALOG: "c4a9f16526e22cc502122c52966554fb6fc426f58d1bae5c80c594f76aac74e3",
    str(FONT_DIR / "organic-roboto-medium.woff2"): "df4d9f6107c4800603407beaac7b0bd9573387afa74274063cb555c23c1e25b2",
    str(FONT_DIR / "organic-droidsans-fallback.woff2"): "a191665038450997b0a2b98af90408243dbde46485ea0d691d01963c5d4657a0",
    str(FONT_DIR / "noto-sans-sc-600.woff2"): "578fb41a3dc2817b703611ad94b5c27dac96a3907c9d6b843c513217b562e1a2",
    str(FONT_DIR / "noto-sans-latin-600.woff2"): "79e274470d1c5a0118eb325e2ea6f2eb2a449336d7fde1a4f20a2f32fe1119ed",
}
EXCLUDED = {".runtime", ".codex", ".git", "tiles", "node_modules", "dist", ".venv",
            ".revisions", "__pycache__", ".partial", ".bundles", ".objects", ".trash"}
MAGIC = (b"PK\x03\x04", b"SQLite format 3", b"\x1f\x8b", b"PMTiles", b"7z\xbc\xaf")
SECRET = re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----"
                    r"|\b(?:ghp_|npm_)[A-Za-z0-9]{36}\b"
                    r"|^\s*(?:MAP_ADMIN_TOKEN|NPM_TOKEN)\s*=\s*[A-Za-z0-9_./+-]{8,}\s*$", re.M)
OSM_XML = re.compile(r"^\s*(?:<\?xml[^>]*>\s*)?<(?:osm|osmChange)(?:\s|>)", re.I)
LINK = re.compile(r"\[[^\]]+]\(([^)]+)\)")
LOCK_FIELDS = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies",
               "name", "version")


def git(*args: str, data: bytes | None = None) -> bytes:
    """只读 Git 输出，路径使用 NUL 分隔以支持空格和非 ASCII 文件名。"""
    return subprocess.run(["git", *args], input=data, stdout=subprocess.PIPE, check=True).stdout


def working_files():
    """遍历已跟踪和未忽略的新文件，单独拒绝链接，避免读取仓库外部内容。"""
    paths = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    for raw in paths.split(b"\0"):
        if not raw:
            continue
        path = Path(raw.decode("utf-8"))
        if any(parent.is_symlink() for parent in (path, *path.parents)):
            raise ValueError(f"{path}: symlink")
        if not path.exists():
            continue
        if not path.is_file() or path.stat().st_size > MAX_SOURCE_BYTES:
            raise ValueError(f"{path}: unsupported entry or oversized file")
        yield path.as_posix(), path.read_bytes()


def git_files(head: bool):
    """检查 index 或 HEAD 中的真实对象，读取内容前先限制单对象大小。"""
    rows = git("ls-tree", "-rz", "HEAD") if head else git("ls-files", "-sz")
    files = []
    for row in rows.split(b"\0"):
        if not row:
            continue
        meta, path = row.split(b"\t", 1)
        fields = meta.split()
        if fields[0] not in {b"100644", b"100755"} or (not head and fields[2] != b"0"):
            raise ValueError(f"{path.decode()}: unsupported Git entry")
        files.append((path.decode(), fields[2 if head else 1]))
    yield from read_objects(files)


def changed_entries(raw: bytes):
    """包含中途添加又删除的数据，以及合并时新加入的文件。"""
    parts = raw.split(b"\0")
    if parts.pop() or len(parts) % 2:
        raise ValueError("invalid Git history output")
    seen = set()
    for header, path in zip(parts[::2], parts[1::2], strict=True):
        fields = header.split()
        if len(fields) != 5 or fields[1] not in {b"100644", b"100755"}:
            raise ValueError(f"{path.decode()}: unsupported history entry")
        item = path.decode(), fields[3]
        if item not in seen:
            seen.add(item)
            yield item


def history_files(base: str):
    rev = "HEAD"
    if base and base != "all":
        start = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").decode().strip()
        rev = start + "..HEAD"
    raw = git("log", "--format=", "-r", "--raw", "--root", "-m", "--no-abbrev",
              "--no-renames", "--no-ext-diff", "--diff-filter=AMT", "-z", rev, "--")
    yield from read_objects(list(changed_entries(raw)))


def read_objects(files):
    # 小批次限制内存占用，避免误加巨型地图包时先读入整个对象。
    batch_size = 32
    for start in range(0, len(files), batch_size):
        yield from read_batch(files[start:start + batch_size])


def read_batch(files: list[tuple[str, bytes]]):
    """严格核对对象 ID 和长度，下载到工作树之外的 LFS 指针也不能冒充源码。"""
    request = b"".join(oid + b"\n" for _, oid in files)
    headers = git("cat-file", "--batch-check", data=request).splitlines()
    for (name, oid), header in zip(files, headers, strict=True):
        parts = header.split()
        if len(parts) != 3 or parts[:2] != [oid, b"blob"] or int(parts[2]) > MAX_SOURCE_BYTES:
            raise ValueError(f"{name}: unsupported or oversized Git object")
    content = git("cat-file", "--batch", data=request)
    offset = 0
    for (name, _), header in zip(files, headers, strict=True):
        if not content.startswith(header + b"\n", offset):
            raise ValueError(f"{name}: inconsistent Git object")
        start = offset + len(header) + 1
        end = start + int(header.split()[-1])
        yield name, content[start:end]
        offset = end + 1


def is_payload(content: str) -> bool:
    text = content.lstrip()
    if not text.startswith(("{", "[")):
        return False
    # 同时识别改扩展名的 GeoJSON、逐行记录、快照与地图包清单。
    try:
        obj, _ = json.JSONDecoder().raw_decode(text)
    except (json.JSONDecodeError, RecursionError):
        return False
    if isinstance(obj, list):
        obj = obj[0] if obj else None
    if not isinstance(obj, dict):
        return False
    return (obj.get("type") in ("Feature", "FeatureCollection", "Topology")
            or obj.get("format") in ("pseudos-vector", "nanbei-luduo-data-v1")
            or {"region_code", "package_version"} <= obj.keys()
            or {"index_version", "places"} <= obj.keys()
            or {"osm3s", "elements"} <= obj.keys())


def check_source(name: str, data: bytes) -> str:
    """拒绝地图包、预览资源、密钥和非源码内容。错误仅列文件名。"""
    path = PurePosixPath(name)
    if EXCLUDED.intersection(part.casefold() for part in path.parts):
        raise ValueError("runtime directory")
    if name in BASELINE:
        original = data.replace(b"\r\n", b"\n") if name == CATALOG else data
        if hashlib.sha256(original).hexdigest() != BASELINE[name]:
            raise ValueError("packaged resource change, keep local data outside Git")
        if path.suffix in {".woff2", ".png"}:
            return ""
    config = path.name in CONFIG_NAMES or name == CATALOG
    if not config and path.suffix not in SOURCE_TYPES and path.name not in SOURCE_NAMES:
        raise ValueError("unknown file type")
    if b"\0" in data or data.startswith(MAGIC):
        raise ValueError("binary content")
    content = data.decode("utf-8-sig")
    if SECRET.search(content) or OSM_XML.match(content) or is_payload(content) or content.lstrip().startswith("version https://git-lfs."):
        raise ValueError("credential, map data or LFS pointer")
    if config:
        parsed = json.loads(content)
        if not isinstance(parsed, dict):
            raise ValueError("invalid config")
        if name == CATALOG and ("entries" not in parsed or
                                "no .mwm packages included" not in parsed.get("attribution", "")):
            raise ValueError("unexpected catalog format")
    return content


def check_lock(name: str, contents: dict[str, str]) -> list[str]:
    """比对 npm 清单与锁文件根包，根级无依赖脚本入口无需锁文件。"""
    manifest = json.loads(contents[name])
    if not any(field in manifest for field in LOCK_FIELDS[:4]):
        return []
    lock = posixpath.join(posixpath.dirname(name), "package-lock.json")
    locked = json.loads(contents.get(lock, "{}")).get("packages", {}).get("")
    if not locked or any(manifest.get(field) != locked.get(field) for field in LOCK_FIELDS):
        return [f"{lock}: missing or out of sync with {name}"]
    return []


def check_doc(name: str, body: str, paths: set[str]) -> list[str]:
    """依据当前审计快照核对 Markdown 链接和技术文档的模块映射。"""
    issues = []
    if name.startswith("docs/"):
        header = re.match(r"^---\n(.+?)\n---", body, re.S)
        covers = re.findall(r"^  - ([^\n]+)$", header[1], re.M) if header else []
        if not covers or "covers:" not in header[1]:
            issues.append(f"{name}: missing covers")
        for target in covers:
            if target not in paths:
                issues.append(f"{name}: missing source {target}")
    for link in LINK.findall(re.sub(r"\x60{3}.*?\x60{3}", "", body, flags=re.S)):
        url = urlsplit(link)
        if url.scheme or url.netloc or not url.path:
            continue
        target = posixpath.normpath(posixpath.join(posixpath.dirname(name), unquote(url.path)))
        if target not in paths:
            issues.append(f"{name}: missing link {target}")
    return issues


def audit(files) -> int:
    """用快照中的文件完成交叉检查，不信任其他版本的同名文件。"""
    contents, paths, issues = {}, set(), []
    for name, data in files:
        try:
            contents[name] = check_source(name, data).replace("\r\n", "\n")
        except (UnicodeError, json.JSONDecodeError):
            issues.append(f"{name}: invalid UTF-8 or JSON")
            continue
        except ValueError as error:
            issues.append(f"{name}: {error}")
            continue
        paths.add(name)
        paths.update(parent.as_posix() for parent in PurePosixPath(name).parents)
    for name, body in contents.items():
        if name.endswith(".md"):
            issues.extend(check_doc(name, body, paths))
        if PurePosixPath(name).name == "package.json":
            issues.extend(check_lock(name, contents))
        if name.endswith("pyproject.toml") and str(PurePosixPath(name).with_name("uv.lock")) not in paths:
            issues.append(f"{name}: missing uv.lock")
    if issues:
        print("\n".join(issues), file=sys.stderr)
        return 1
    print(f"Checked {len(contents)} files, data boundaries, manifests and documentation links.")
    return 0


def audit_boundaries(files) -> int:
    count = 0
    for name, data in files:
        try:
            check_source(name, data)
        except (UnicodeError, json.JSONDecodeError, RecursionError):
            raise ValueError(f"{name}: invalid UTF-8 or JSON") from None
        except ValueError as error:
            raise ValueError(f"{name}: {error}") from None
        count += 1
    print(f"Checked {count} Git-visible entries for packaged data and credentials.")
    return 0


def main() -> int:
    """默认检查工作树，也可单独审计暂存对象、HEAD 或可达提交。"""
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--head", action="store_true")
    group.add_argument("--index", action="store_true")
    group.add_argument("--history", nargs="?", const="all", help="检查全部历史，或传入起点以检查从该提交到 HEAD 的变化")
    parser.add_argument("--data-only", action="store_true", help="只核验数据边界，不要求同一提交包含其他功能的文档")
    args = parser.parse_args()
    try:
        files = git_files(args.head) if args.head or args.index else working_files()
        if args.history:
            files = history_files(args.history)
        return audit_boundaries(files) if args.history or args.data_only else audit(files)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Audit failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
