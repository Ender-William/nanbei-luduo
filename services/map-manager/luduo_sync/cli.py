"""南北路多公开数据同步、镜像和断网部署的命令行入口。"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tomllib
import zipfile
from functools import partial
from pathlib import Path

from . import deploy, extracts, feed, impact, portable, sources
from .bundle import bundle
from .kit import build_kit
from .media import check_bundle, import_bundle
from .publish import publish
from .rebuild import Build, rebuild
from .store import DataError, Store, decode_index


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("extracts", "在本地查询 Geofabrik 的公开提取区域"),
        ("plan", "根据精确的提取区域 ID 创建制图原料计划"),
        ("source-check", "比较制图原料、地形网格和公开元数据"),
        ("source-download", "匿名同步原料和校验文件"),
        ("build-status", "离线比较地图和显示资源使用的每份原料"),
        ("build", "只用本机工具链和已校验原料重建地图"),
        ("publish", "只发布活动地图，按需附带离线运行环境"),
        ("windows", "使用已验证的套件和 Node 制作 Windows x64 便携 ZIP"),
        ("bundle", "生成只包含当前清单的单文件离线 ZIP"),
        ("check-bundle", "断网预检 ZIP 与本地缓存及可选部署的差异"),
        ("import-bundle", "校验单文件 ZIP 并增量导入本地缓存"),
        ("serve", "在本机提供只读索引和文件"),
        ("check", "比较成品数据快照和本地文件"),
        ("download", "匿名下载变化的成品文件"),
        ("file", "检查或单独下载指定的一个文件"),
        ("verify", "离线校验全部下载文件"),
        ("deploy", "离线安装一套完整快照"),
        ("active", "校验已安装数据并返回当前目录"),
        ("rollback", "校验并切回上个版本"),
    ):
        sub = commands.add_parser(name, help=help_text)
        _options(sub, name)
    return parser


def _options(sub, name: str):
    if name == "file":
        sub.add_argument("--path", required=True, help="分发索引中的原始路径")
        sub.add_argument("--out", type=Path, required=True, help="本机目标文件")
        sub.add_argument("--check", action="store_true", help="只比较，不写入")
    elif name not in {"active", "rollback"}:
        sub.add_argument("--cache", type=Path, required=True, help="本地索引和对象目录")
    if name in {"deploy", "active", "rollback"}:
        sub.add_argument("--target", type=Path, required=True, help="部署根目录")
    if name in {"check", "download", "file"}:
        sub.add_argument("--url", required=True, help="HTTPS 只读分发根地址")
    if name in {"check", "download", "file", "verify", "deploy", "build", "build-status", "extracts", "plan"}:
        sub.add_argument("--pin", help="从可信渠道取得的索引 SHA-256")
    _export_options(sub, name)
    if name == "extracts":
        sub.add_argument("--query", default="", help="按提取 ID、名称或国家代码筛选")
    if name == "plan":
        sub.add_argument("--extract", action="append", required=True, help="区域代码=提取标识，可以重复")
        sub.add_argument("--out", type=Path, required=True, help="新的 TOML 文件路径")
        sub.add_argument("--terrain", action="store_true", help="按区域包围盒附加高程网格")
        sub.add_argument("--osm-only", action="store_true", help="不自动加入参考、目录和字体原料")
    if name.startswith("source-"):
        sub.add_argument("--plan", type=Path, required=True, help="制图原料 TOML 配置")
        sub.add_argument("--select", action="append", help="只处理指定路径或以 / 结尾的目录，可重复，保留其他条目")
    if name in {"check", "check-bundle", "verify"}:
        sub.add_argument("--target", type=Path, help="同时检查当前部署的完整性与版本")
    if name in {"check-bundle", "import-bundle"}:
        sub.add_argument("--archive", type=Path, required=True, help="整份离线 ZIP")
        sub.add_argument("--sha256", required=True, help="从可信渠道独立核对的整包 SHA-256")
    if name == "source-download":
        sub.add_argument("--refresh", action="store_true", help="即使版本标识相同也重新获取")
    if name == "build-status":
        sub.add_argument("--maps", type=Path, help="读取服务的活动地图根目录")
        sub.add_argument("--display", type=Path, help="含来源记录的地图显示资源目录")
    if name == "build":
        _build_options(sub)


def _export_options(sub, name):
    if name == "windows":
        sub.add_argument("--pin", required=True, help="可信成品索引 SHA-256")
        sub.add_argument("--runtime", required=True, type=Path, help="已缓存的 Windows Node 目录")
        sub.add_argument("--plan", type=Path, help="可信的 windows-x64.toml，仓库内可省略")
        sub.add_argument("--out", required=True, type=Path, help="输出 ZIP，不能已存在")
    if name == "publish":
        sub.add_argument("--maps", type=Path, required=True, help="读取服务的活动地图根目录")
        sub.add_argument("--kit", action="store_true", help="附带运行环境、SDK、显示资源和更新工具")
        sub.add_argument("--display", type=Path, help="使用 prepare_display.py 生成的渲染资源")
        sub.add_argument("--sources", type=Path, help="显式附带原料仓库内的全部文件")
    if name == "serve":
        sub.add_argument("--port", type=int, default=5198, help="仅监听 127.0.0.1")


def _build_options(sub):
    for name in ("code", "name", "version"):
        sub.add_argument("--" + name, required=True)
    sub.add_argument("--out", type=Path, required=True)
    sub.add_argument("--planetiler", type=Path, required=True, help="本机 planetiler.jar")
    sub.add_argument("--service", type=Path, help="map-data 源码目录，含 tools 和构建依赖")
    sub.add_argument("--source-code", default="", help="共用一个 PBF 时指定原料代码")
    sub.add_argument("--bounds", default="", help="西,南,东,北")
    sub.add_argument("--max-zoom", type=int, default=14)
    sub.add_argument("--terrain-attribution", default="", help="构建 DEM 并附加适用署名，需要 --bounds")
    sub.add_argument("--terrain-floor", type=float, help="可选最低海拔（米），沿海示例用 0，默认保留负高程")
    sub.add_argument("--compact-overviews", action="store_true")


def _build(args, root, cache):
    if not root and not args.service:
        raise DataError("请指定部署在本机的 --service 制图工具目录")
    service = args.service or root / "services/map-data"
    build = Build(args.code, args.name, args.version, args.out.resolve(), service.resolve(),
                  args.planetiler.resolve(), args.bounds, args.max_zoom, args.terrain_attribution,
                  args.compact_overviews, source_code=args.source_code, terrain_floor=args.terrain_floor)
    return rebuild(cache, build, pin=args.pin)


def _progress(row: dict):
    print(row["state"], row["path"], row.get("bytes") or "-", file=sys.stderr, flush=True)


def _source_command(args, cache: Store):
    with args.plan.open("rb") as file:
        plan = sources.parse_plan(tomllib.load(file))
    if args.command == "source-check":
        return {"items": sources.check(cache, plan, select=args.select)}
    return {"sha256": sources.sync(cache, plan, _progress, refresh=args.refresh, select=args.select)}


def _verify(cache: Store, pin: str | None):
    raw = cache.read_index()
    fingerprint = hashlib.sha256(raw).hexdigest()
    if pin is not None and pin != fingerprint:
        raise DataError("索引 SHA-256 与指定值不符")
    items = cache.verify(decode_index(raw))
    return {"sha256": fingerprint, "files": len(items), "bytes": sum(i["bytes"] for i in items)}


def _inspect(args, cache):
    if args.command == "check-bundle":
        result = check_bundle(args.archive, args.sha256, cache)
    elif args.command == "check":
        result = feed.check_feed(cache, args.url, args.pin)
    else:
        result = _verify(cache, args.pin)
    if args.target:
        result["deployment"] = deploy.status(args.target.resolve(), result["sha256"])
    return result


def _windows(args, cache: Store, root: Path | None):
    if args.plan is None and root is None:
        raise DataError("请指定受信任的 Windows 运行环境 --plan")
    plan = args.plan or (root / "tools/offline/windows-x64.toml")
    with plan.open("rb") as handle:
        sources_plan = sources.parse_plan(tomllib.load(handle))
    if len(sources_plan) != 1:
        raise DataError("运行环境清单只能包含 node.zip")
    return portable.windows(cache, args.pin, Store(args.runtime), sources_plan[0], args.out)


def _execute(args, root):
    name = args.command
    if name in {"active", "rollback"}:
        action = deploy.active if name == "active" else deploy.rollback
        return {"path": str(action(args.target.resolve()))}
    if name == "file":
        return feed.file(args.url, args.path, args.out, args.pin, check_only=args.check)
    cache = Store(args.cache)
    if name == "extracts":
        return extracts.search(cache, args.query, args.pin)
    if name == "plan":
        return extracts.plan(cache, args.extract, args.out, terrain=args.terrain, pin=args.pin,
                             osm_only=args.osm_only)
    if name.startswith("source-"):
        return _source_command(args, cache)
    if name == "build-status":
        return impact.report(cache, args.maps, args.display, args.pin)
    if name == "build":
        return _build(args, root, cache)
    if name == "import-bundle":
        return {"sha256": import_bundle(args.archive, args.sha256, cache)}
    if name == "windows":
        return _windows(args, cache, root)
    if name == "bundle":
        return bundle(cache)
    if name == "publish":
        if args.display and not args.kit:
            raise DataError("使用 --display 时需要 --kit")
        kit = partial(build_kit, root, display=args.display) if args.kit else None
        raw = Store(args.sources) if args.sources else None
        return {"sha256": publish(cache, args.maps, resources=kit, sources=raw)}
    if name == "serve":
        with feed.serve(cache, args.port) as server:
            print(f"http://127.0.0.1:{server.server_port}/index.json", file=sys.stderr, flush=True)
            server.serve_forever()
    if name == "download":
        return {"sha256": feed.pull(cache, args.url, args.pin, _progress)}
    if name == "deploy":
        return {"path": str(deploy.deploy(cache, args.target, args.pin))}
    return _inspect(args, cache)


def main(root: Path | None = None) -> int:
    args = _parser().parse_args()
    try:
        result = _execute(args, root)
        print(json.dumps(result, ensure_ascii=True, indent=2))
        if any(item.get("state") == "unreachable" for item in result.get("items", [])):
            return 2
        return 0
    except KeyboardInterrupt:
        return 130
    except (ValueError, OSError, zipfile.BadZipFile, EOFError, OverflowError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=True), file=sys.stderr)
        return 1
