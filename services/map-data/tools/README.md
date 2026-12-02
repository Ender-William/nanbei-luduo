# 地图包构建工具

这些脚本只在构建阶段使用。输出的区域包是运行时资产，**不进入 Git**；
仓库只保留转换、校验和服务代码。

## 1. 准备

需要 Java 21+、Python 3.10+、Node 24+（使用内置 `node:sqlite` 与
FTS5）。Planetiler jar 需要手动下载：

```text
curl -L -o planetiler.jar \
  https://github.com/onthegomap/planetiler/releases/download/v0.10.2/planetiler.jar
```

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

## 3. 许可与署名

Planetiler 默认 OpenMapTiles profile 生成的是 OpenMapTiles/OSM 派生
数据。页面必须展示 manifest 中的 `attribution`；不能把 Organic Maps
写成数据提供方，除非实际使用了它的资产。
