# 地图包构建工具

这些脚本只在构建阶段使用。仓库不提供地图包。下载原料、归档、临时文件和制图产物均留在仓库外或被忽略的运行目录。完整的[匿名原料获取、断网重建与同源双包示例](../../../docs/04-offline-data.md)使用 `tools/offline.py`。下面列出可单独组合的底层工具。

## 1. 准备

推荐 Java 21、Python 3.12+、Node 24.12+（使用 `node:sqlite` 与 FTS5）。在仓库根目录运行 `npm ci --prefix services/map-data` 和 `uv sync --locked --group builder --project services/map-manager`。从[工具清单](../../../tools/offline/builder.toml)下载固定摘要的 Planetiler。

```sh
python -S tools/offline.py source-download --plan tools/offline/builder.toml --cache .runtime/builder-tools
python -S tools/offline.py deploy --cache .runtime/builder-tools --target .runtime/builder-active
```

`deploy` 返回路径下的 `raw/planetiler.jar` 可供制图使用。下文 `tools/*.mjs` 的相对路径以 `services/map-data` 为当前目录。

## 2. 构建

```text
node tools/build-package.mjs \
  --osm /data/osm/monaco-latest.osm.pbf \
  --out /data/packages/MC \
  --region-code MC \
  --region-name 摩纳哥 \
  --planetiler /data/tools/planetiler.jar \
  --bounds 7.40,43.48,7.60,43.76 \
  --version 2026.10.20-1
```

`--bounds=minLon,minLat,maxLon,maxLat` 直接传给 Planetiler，限制最终
输出瓦片集合。省略时 Planetiler 会按全球范围生成 Natural Earth 填充，
即使区域 OSM 很小也可能产生数 GB 的无关切片。

流程：

1. Planetiler 把 OSM PBF 转为 MBTiles；
2. `trim-mbtiles.mjs` 裁剪渲染/检索不需要的 MVT 属性；
3. `extract_mbtiles.py` 把 MBTiles 转成
   `tiles/{z}/{x}/{y}.mvt`，并写 `manifest.json`；
4. `build-search-index.mjs` 从最大层级瓦片中提取地名/POI，写
   `search.sqlite`（SQLite FTS5 + R*Tree）；地点/地址总数不超过
   20,000 时额外写 `search.json` 兼容镜像。

`map-data` 只读 `<MAP_DATA_ROOT>/<region>/manifest.json`、`tiles/` 和
`search.sqlite`（旧包可读 `search.json`）。构建失败会保留旧目录；
`--force` 只用于开发环境。索引包含 `meta.format`、区域/包版本与条目数，
导入前由后端只读校验。

地址提取不再按 20,000 条截断；大区域（例如 Luxembourg 的 175,291 条
地址）全部写入 SQLite，运行时按前缀/FTS 查询并受 256MB 容器内存约束。
地图包、SQLite 索引与 PBF 均属于运行时资产，**不得提交到 Git**。

## 3. 从已有包派生新版本

在 `services/map-data` 下运行以下命令。输入应为固定版本目录，不能是带有 `.active.json` 的活动入口。目标必须是尚不存在的独立目录。

```sh
node tools/derive-package.mjs --input /data/source/MC --out /data/next/MC \
  --version mc-next --compact-overviews
```

工具保留来源包，复制地址和地点索引，更新版本、字节数及 SHA-256，最后将临时目录改名为输出目录。默认原样复制 MVT。可选的 `--compact-overviews` 使用同一仓库 SDK 中的底图可见性规则，需要完整源码和 Node 24.12+。它只优化低于最高源层级的瓦片，剔除这些层级不会绘制的底图几何，简化线段并按图层调整精度。点保留原坐标。遇到退化、方向翻转或面积变化过大的环时自动提高精度。该模式有损，适合 SDK 显示用途。需要原始几何分析时请使用来源包。

## 4. 从 OSM 路线关系提取主题数据

在构建机使用项目已有的 osmium 依赖，输入可以是 OSM PBF 或 XML。示例不需要外部网络服务。

```sh
uv run --with-requirements requirements-build.txt python tools/extract_routes.py \
  --osm /data/source.osm.pbf --out /data/routes.geojsonl
```

提取器依次读取关系、被引用的道路和节点。缺失节点处断开，跨日期变更线的线路在两侧分别绘制。徒步包括 hiking、walking 和 foot，骑行包括 bicycle 和 mtb。轨道交通保留 subway、tram、light_rail、train、monorail 和 funicular 的真实类别及关系引用的站点。仅处理直接引用的成员，子关系按其自身标签独立提取。公交车线路和规划中线路不在这一层内。输出是构建期中间文件，禁止提交。

将提取流附加到固定底图版本。相邻区域可共用同一份提取流。

```sh
node tools/derive-package.mjs --input /data/source/MC --out /data/enhanced/MC \
  --version mc-routes --routes /data/routes.geojsonl --compact-overviews
```

构建时使用 geojson-vt 和 vt-pbf，仅向已有的 XYZ 瓦片追加主题图层。最高源层级保留所有适用线路。小比例尺从 z9 显示轨道、z10 显示国家和国际路线、z12 显示区域路线及站点、z13 显示本地路线。仅将切片产出的图层写入 `vector_layers`，实际起始层级记录在 `layer_min_zoom`。拒绝覆盖同名图层。处理范围以 PBF 和底图瓦片的交集为限，具体城市能否显示地铁取决于 OSM 中的 subway 关系。

## 5. 构建离线高程

准备西南角命名的单度 HGT 或 HGT.GZ，例如 `N43E007.hgt.gz`。支持每边 1201 或 3601 个采样点的有符号大端 16 位数据。脚本只读取本地目录，不会自动联网。示例使用 Python 标准库。

```sh
python tools/build_dem.py --hgt-dir /data/heights --bounds 7.4,43.48,7.6,43.76 \
  --min-zoom 10 --max-zoom 14 --size 33 --out /data/shared-dem
node tools/derive-package.mjs --input /data/source/MC --out /data/terrain/MC \
  --version mc-elevation --terrain-dir /data/shared-dem --terrain-attribution "高程来源署名"
```

脚本按 XYZ 瓦片重采样，输出从西北角开始的行优先小端 Float32 高程，单位米，每边含两端采样点。重叠区域应在统一范围上构建一次，再由派生工具筛选到各包。外沿超出构建范围的部分按边缘值延伸。空值不参与插值，无法插值时停止发布。默认保留负高程，`--floor 0` 适合将海底压到海平面的海岸演示。建议每边 33 点。一次最多生成 50,000 块，请按实际范围选取层级。

数据来源与署名由制作者提供。若使用 [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)，可查阅 [Skadi HGT 路径](https://github.com/tilezen/joerd/blob/master/docs/use-service.md)和[分区域署名说明](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)。发布派生数据前核对所选源的许可，并把适用署名写入包清单。

## 6. 许可与署名

Planetiler 默认 OpenMapTiles profile 生成的是 OpenMapTiles/OSM 派生
数据。页面必须展示 manifest 中的 `attribution`。不能把 Organic Maps
写成数据提供方，除非实际使用了它的资产。
