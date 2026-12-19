---
covers:
  - tools/offline
  - tools/osm-builder
  - services/map-manager/luduo_sync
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
