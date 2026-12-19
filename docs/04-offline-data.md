---
covers:
  - tools/offline
  - tools/osm-builder
  - tools/prepare_display.py
  - services/map-manager/luduo_sync
  - services/map-manager/luduo_manager/mapdata/display_update.py
  - services/map-data/tools
  - services/map-data/display.mjs
---

# 从公开原料制作离线地图

示例从仓库根目录执行。数据、下载断点、部署目录、日志、用户令牌和测试产物都留在仓库外或被忽略的 `.runtime/`。不要把这些目录加入 Git、npm、Docker 构建上下文或公开网站。下面的 `publish` 只制作指定的本地目录，`serve` 只监听本机回环地址。是否向其他人提供数据由持有者根据授权决定。

## 1. 选择来源和范围

| 输入 | 配置与来源 | 用途与注意事项 |
| --- | --- | --- |
| 区域提取 | [Geofabrik 索引](https://download.geofabrik.de/technical.html)、[OSM France 提取](https://download.openstreetmap.fr/extracts/europe/france/provence_alpes_cote_d_azur/) | `[osm]` 的区域代码映射到匿名 HTTPS `.osm.pbf` 文件。底图、地址、检索和路线都来自同一提取文件。[OSM 署名与 ODbL](https://www.openstreetmap.org/copyright) |
| 参考图层 | [Natural Earth](https://www.naturalearthdata.com/downloads/)、[水域多边形](https://osmdata.openstreetmap.de/data/water-polygons.html)、[湖中心线](https://github.com/acalcutt/osm-lakelines) | `reference` 组。即使目标区域很小，也要为全球参考数据预留空间。 |
| 地形 | [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)、[Skadi](https://github.com/tilezen/joerd/blob/master/docs/use-service.md) | `[terrain].bounds` 展开为一度网格 `terrain/*.hgt.gz`。按[来源说明](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)补充对应区域的数据署名。 |
| 地区名称与字体 | [Organic Maps 数据目录](https://github.com/organicmaps/organicmaps/tree/master/data)、[字体声明](../services/map-data/assets/FONT-NOTICES.md) | `catalog` 包含地区名称、元数据和 Geofabrik 索引。`fonts` 包含两份原始 TTF。地区目录只有元信息，没有地图瓦片。 |
| 运行与制图工具 | [Windows x64](../tools/offline/windows-x64.toml)、[GNU/Linux x64](../tools/offline/linux-x64.toml)、[Planetiler](../tools/offline/builder.toml) | 这些计划固定了各自的下载地址和 SHA-256。用独立缓存保存。更新固定版本需核对发布方的新版地址与摘要，不自动追随未知的新版本。 |

在 `[files]` 中可以补充逻辑文件名和匿名 HTTPS 地址，`[sha256]` 可按文件名固定期望摘要。跨日期变更线的范围分成两块。每份计划最多 4096 项，大范围应拆成多份计划和独立缓存。区域提取的包围盒可能覆盖没有真实数据的地方。检查当地覆盖和许可后再使用。

匿名指下载无需注册或令牌。工具不发送用户 Cookie、管理令牌或浏览器会话，禁用环境代理，不接受带凭据、查询参数或片段的源地址。本机回环可使用 HTTP，GitHub 发布附件支持限定的临时跳转。上游仍能看到请求来源 IP、时间和文件路径。请遵守限流、缓存、署名和再分发规则。不要批量抓取 OSM 在线瓦片。

## 6. 制作本地快照

导出只选择活动版本及允许的文件。不要改写已有版本的地图字节后沿用相同的版本号。发布目录和地图目录必须相互独立。`--kit` 会离线打包 npm SDK、带运行依赖的读取服务、Demo、显示资源及标准库更新工具 `tool/luduo.pyz`。不含 Node 可执行文件和管理服务。首次准备机需有 npm 依赖缓存。`--display` 必须配合 `--kit`。省略它会携带基线显示资源。

## 5. 更新显示资源、核对构建依赖

地图使用的字体和地区名称可独立更新。制图容器外也可以在开发机用锁定的可选依赖组生成显示目录。以下命令假设已经缓存构建依赖，`.runtime/display-2` 尚不存在。

```sh
uv run --offline --locked --project services/map-manager --group builder python tools/prepare_display.py --cache .runtime/inputs --pin "$pin" --out .runtime/display-2
```

目录元数据必须成对提供。已知字体可以复用基线 WOFF2，源字体变化时执行离线转换。输出包含地区目录、字体、许可说明及 `display-sources.json`。使用 `MAP_DISPLAY_ROOT` 或 `createMapDataServer({ dataRoot, displayRoot })` 指向整个生成目录。服务在启动时校验清单、8 份输出和目录版本，拒绝不完整的清单、损坏文件、符号链接或目录联接。它只读取固定文件。切换显示目录后重启读取实例，再由宿主调用 `map.refreshCatalog()`。没有外置配置时使用随代码维护的基线字体和名称目录。

`build-status` 从地图 manifest 和显示来源记录中读取 `source_files`，逐个核对实际使用的本地对象。无关目录的版本变化不会让所有地图都重建。`current` 表示记录的依赖相符，`rebuild` 表示输入已更新或显示输出有损坏，`blocked` 表示输入缺失或损坏，`untracked` 表示没有足够的依赖记录。旧版显示记录的 `outputs` 为空时只有输入校验，请重新生成再供外置服务使用。地图本体完整性另用 `verify`、`active` 和读取服务的 `/readyz` 核对。修改制图算法或工具版本后应按运维策略重新生成，输入相同并不能排除算法变化。
