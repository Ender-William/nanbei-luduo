---
covers:
  - tools/offline.py
  - tools/offline
  - tools/osm-builder
  - tools/prepare_display.py
  - services/map-manager/luduo_sync
  - services/map-manager/luduo_manager/mapdata/display_update.py
  - services/map-manager/luduo_manager/mapdata/source_jobs.py
  - services/map-data/tools
  - services/map-data/display.mjs
  - tests/offline_smoke.py
  - tests/compose_smoke.py
---

# 从公开原料制作离线地图

**南北路多提供组件、格式和工具，不提供数据包或公共更新服务器。** 应用方确定使用区域，向获准的数据源获取原料，生成并校验自己的数据。浏览地图的用户按视口自动加载，无需选择地图包。已有可信介质的部署者可以直接阅读[离线安装、检查与回退](05-deployment.md)。

示例从仓库根目录执行。数据、下载断点、部署目录、日志、用户令牌和测试产物都留在仓库外或被忽略的 `.runtime/`。不要把这些目录加入 Git、npm、Docker 构建上下文或公开网站。下面的 `publish` 只制作指定的本地目录，`serve` 只监听本机回环地址。是否向其他人提供数据由持有者根据授权决定。

## 1. 选择来源和范围

基础命令 `python -S tools/offline.py --help` 使用 Python 3.11+ 标准库。Linux 可将 `python` 换为 `python3`。先审阅本地 TOML 和上游条款。每类数据可独立检查和下载。

| 输入 | 配置与来源 | 用途与注意事项 |
| --- | --- | --- |
| 区域提取 | [Geofabrik 索引](https://download.geofabrik.de/technical.html)、[OSM France 提取](https://download.openstreetmap.fr/extracts/europe/france/provence_alpes_cote_d_azur/) | `[osm]` 的区域代码映射到匿名 HTTPS `.osm.pbf` 文件。底图、地址、检索和路线都来自同一提取文件。[OSM 署名与 ODbL](https://www.openstreetmap.org/copyright) |
| 参考图层 | [Natural Earth](https://www.naturalearthdata.com/downloads/)、[水域多边形](https://osmdata.openstreetmap.de/data/water-polygons.html)、[湖中心线](https://github.com/acalcutt/osm-lakelines) | `reference` 组。即使目标区域很小，也要为全球参考数据预留空间。 |
| 地形 | [Mapzen Terrain Tiles](https://registry.opendata.aws/terrain-tiles/)、[Skadi](https://github.com/tilezen/joerd/blob/master/docs/use-service.md) | `[terrain].bounds` 展开为一度网格 `terrain/*.hgt.gz`。按[来源说明](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)补充对应区域的数据署名。 |
| 地区名称与字体 | [Organic Maps 数据目录](https://github.com/organicmaps/organicmaps/tree/master/data)、[字体声明](../services/map-data/assets/FONT-NOTICES.md) | `catalog` 包含地区名称、元数据和 Geofabrik 索引。`fonts` 包含两份原始 TTF。地区目录只有元信息，没有地图瓦片。 |
| 运行与制图工具 | [Windows x64](../tools/offline/windows-x64.toml)、[GNU/Linux x64](../tools/offline/linux-x64.toml)、[Planetiler](../tools/offline/builder.toml) | 这些计划固定了各自的下载地址和 SHA-256。用独立缓存保存。更新固定版本需核对发布方的新版地址与摘要，不自动追随未知的新版本。 |

在 `[files]` 中可以补充逻辑文件名和匿名 HTTPS 地址，`[sha256]` 可按文件名固定期望摘要。跨日期变更线的范围分成两块。每份计划最多 4096 项，大范围应拆成多份计划和独立缓存。区域提取的包围盒可能覆盖没有真实数据的地方。检查当地覆盖和许可后再使用。

匿名指下载无需注册或令牌。工具不发送用户 Cookie、管理令牌或浏览器会话，禁用环境代理，不接受带凭据、查询参数或片段的源地址。本机回环可使用 HTTP，GitHub 发布附件支持限定的临时跳转。上游仍能看到请求来源 IP、时间和文件路径。请遵守限流、缓存、署名和再分发规则。不要批量抓取 OSM 在线瓦片。

## 2. 检查与匿名下载

[示例计划](../tools/offline/demo.toml)列出摩纳哥、法国滨海阿尔卑斯省及其沿海部分高程。清单只含配置。首次完整下载约需 1.55 GB，实际上游体积会变化。构建、旧版本和中间文件需要额外空间。`source-check` 会连接上游查版本，但不会安装或切换本地地图。

```sh
python -S tools/offline.py source-check --plan tools/offline/demo.toml --cache .runtime/inputs
python -S tools/offline.py source-download --plan tools/offline/demo.toml --cache .runtime/inputs
python -S tools/offline.py verify --cache .runtime/inputs
```

命令将 JSON 写到标准输出，进度写到标准错误。记录返回的索引 `sha256`。校验中使用 `--pin` 可锁定某份索引。请通过可信渠道独立核对该值，摘要本身不能证明发布者身份。

| 状态 | 建议操作 |
| --- | --- |
| `current` | 本地对象完整，且上游版本信息与缓存一致。 |
| `missing`、`update`、`corrupt` | 需要补齐、更新或修复相应对象。 |
| `unknown` | 上游没有足够可靠的版本信息。下载会重新获取并计算内容摘要。 |
| `unreachable` | 上游暂时不可用。检查命令给出逐项结果并返回 2，可以保留旧快照离线工作。 |
| `removed` | 全量计划已移除该项。先确认依赖，下一次全量同步会从当前索引移除，但不会自动删除旧对象。 |

完整同步以当前计划为准。用相同缓存轮流做几份不同计划的全量同步会替换索引。需要保留其他输入时，重复指定 `--select`。以斜线结尾的路径表示目录，其他路径精确匹配，选择必须全部命中服务器或本地计划。

```sh
python -S tools/offline.py source-check --plan tools/offline/demo.toml --cache .runtime/inputs --select osm/ --select terrain/
python -S tools/offline.py source-download --plan tools/offline/demo.toml --cache .runtime/inputs --select osm/FR_PACA.osm.pbf --select terrain/
```

如果某个目录服务不可达，现有直链仍可单独使用。首次只准备沿海示例时也可选 `--select sources/ --select osm/FR_PACA.osm.pbf --select terrain/ --select fonts/ --select catalog/countries.json --select catalog/countries_meta.txt`。缺少制图输入时构建会明确失败。原料同步校验所有保留的对象，再原子替换 `index.json`。支持条件续传的文件保留断点，重新运行同一命令即可。上游在下载中切换版本时重新检查。对版本标识有怀疑可用 `source-download --refresh` 强制重取。

**制作其他区域**时，可先下载 Geofabrik 的目录，在本地查询提取 ID，再生成一份新计划。`--osm-only` 只保留提取文件和显式请求的高程，仍要另备参考数据才能制图。

```sh
python -S tools/offline.py source-download --plan tools/offline/catalog.toml --cache .runtime/index --select catalog/geofabrik.json
python -S tools/offline.py extracts --cache .runtime/index --query monaco
python -S tools/offline.py plan --cache .runtime/index --extract MC=monaco --terrain --out .runtime/monaco.toml
python -S tools/offline.py source-check --plan .runtime/monaco.toml --cache .runtime/monaco-inputs
```

若目标机不能联网，在准备机上执行 `bundle --cache .runtime/inputs`，将生成的 ZIP 和独立核验的摘要交给目标机，通过 `import-bundle` 导入独立原料缓存。制图工具链也必须预置，详见[部署说明](05-deployment.md)。

## 3. 在准备机上保存制图环境

运行服务和制作地图需要的依赖不同。容器示例使用 Linux amd64、Docker BuildKit 和 Compose v2。先在有网络的准备机上执行。`$PWD` 指仓库根目录。示例采用 Bash，跨到其他主机后需重新设置变量。目录和缓存使用绝对路径。

```sh
set -eu
mkdir -p .runtime
python -S tools/offline.py source-download --plan tools/offline/builder.toml --cache .runtime/builder-tools
python -S tools/offline.py deploy --cache .runtime/builder-tools --target .runtime/builder-active
builder_dir=$(python -S tools/offline.py active --target .runtime/builder-active | python -c 'import json,sys; print(json.load(sys.stdin)["path"])')

docker build --build-context planetiler="$builder_dir/raw" -f tools/offline/builder.Dockerfile -t nanbei-luduo-builder:local .
docker build -t nanbei-luduo-read:local services/map-data
docker build -t nanbei-luduo-manager:local services/map-manager
docker build -f services/map-manager/Dockerfile.offline -t nanbei-luduo-offline:local services/map-manager
```

四个镜像分别提供制图、纯读取、轻量管理和 ZIP 直挂能力。镜像不复制地图。只运行读取 API 可只准备读取镜像。制图镜像包含 Java、Node、Planetiler、PyOsmium 和字体工具。轻量管理镜像可以复用相同锁文件生成的构建依赖阶段，最终虚拟环境剔除制图依赖。

```sh
docker build --target dependencies --build-context planetiler="$builder_dir/raw" -f tools/offline/builder.Dockerfile -t luduo-warm:local .
docker build --network=none --build-arg MAP_PYTHON_STAGE=luduo-warm:local -t nanbei-luduo-manager:local services/map-manager
```

手动安装时，开发机需 Node 24.12+、npm、Python 3.12+ 与 uv，制图另需 Java 21 和校验过的 Planetiler。可先执行 `npm ci --prefix services/map-data` 和 `uv sync --locked --group builder --project services/map-manager`。在 GNU/Linux x86_64 上可选择[工具安装脚本](../tools/osm-builder/install.sh)。首次联网安装会缓存工具和参考数据。离线重装前，保留 `MAP_TOOL_CACHE`、`MAP_NPM_CACHE`，将 `MAP_BUILD_PYTHON` 指向具备 osmium 的 Python，再设 `MAP_BUILD_OFFLINE=1`。注意脚本需要 Bash 和本地 npm 缓存。全新离线目标机优先导入已制作好的镜像，避免在目标机重新解析依赖。

## 4. 用本地原料断网制图

以下示例生成沿海区域，工作目录需允许容器用户 1000 写入。首次运行前确认 `.runtime/inputs` 已通过校验。输入只读，输出不可覆盖现有版本。更换数据或处理流程时应分配新的 `package_version` 并使用新的输出目录。

```sh
set -eu
inputs="$PWD/.runtime/inputs"
outputs="$PWD/.runtime/build-1"
mkdir -p "$outputs"
pin=$(python -S tools/offline.py verify --cache "$inputs" | python -c 'import json,sys; print(json.load(sys.stdin)["sha256"])')
terrain_credit="Mapzen Terrain Tiles · Europe terrain data produced using Copernicus data and information funded by the European Union - EU-DEM layers · ETOPO1 NOAA · SRTM, GMTED2010 USGS"

docker run --rm --pull never --network none --cpus 2 --memory 3g \
  --mount "type=bind,src=$inputs,dst=/sources,readonly" \
  --mount "type=bind,src=$outputs,dst=/out" \
  -e PSEUDOS_PLANETILER_HEAP=-Xmx1536m nanbei-luduo-builder:local \
  build --cache /sources --pin "$pin" --planetiler /opt/map-builder/planetiler.jar \
  --code FR_PACA --name Riviera --version coast-1 --out /out/FR_PACA \
  --bounds=6.9,43.48,8.0,43.95 --max-zoom 14 --compact-overviews \
  --terrain-attribution "$terrain_credit" --terrain-floor 0

docker run --rm --pull never --network none --entrypoint python \
  --mount "type=bind,src=$inputs,dst=/sources,readonly" \
  --mount "type=bind,src=$outputs,dst=/out" nanbei-luduo-builder:local \
  tools/prepare_display.py --cache /sources --pin "$pin" --out /out/display
```

`--terrain-floor 0` 是这段海岸的示例选择。默认保留负高程，其他地区应根据真实地形决定。省略 `--terrain-attribution` 时不生成 DEM。输入 PBF 应覆盖指定范围，`--source-code` 可显式指定同一缓存中的另一份 PBF。无相关 OSM 路线或缺少成员道路时，地图不能凭空补齐线路。制图过程中请核对缺失要素和原料许可。

**演练跨包**时先用一份提取文件生成公共底图，再从同一版本派生两个重叠的区域目录，使交界处瓦片、路线与高程使用同一份数据。下列范围仅用于渲染验证，行政边界请另行核实。法国窗口只覆盖滨海阿尔卑斯省的一部分。此处的 Node 工具命令在已安装 `services/map-data` 依赖的主机执行。

```sh
node services/map-data/tools/derive-package.mjs --input .runtime/build-1/FR_PACA \
  --out .runtime/maps-1/MC --code MC --name Monaco --version mc-1 \
  --bounds=7.40858,43.48382,7.59567,43.75293
node services/map-data/tools/derive-package.mjs --input .runtime/build-1/FR_PACA \
  --out .runtime/maps-1/FR_PACA --code FR_PACA --name Riviera --version fr-1 \
  --bounds=6.9,43.55,8.0,43.95
python -S tools/offline.py build-status --cache .runtime/inputs --maps .runtime/maps-1 --display .runtime/build-1/display
```

启动本机 Demo 时指定 `MAP_DATA_ROOT` 为 `.runtime/maps-1` 和 `MAP_DISPLAY_ROOT` 为 `.runtime/build-1/display`。使用[摩纳哥与法国交界](http://127.0.0.1:5199/#map=16/43.7305/7.420)、[尼斯线路](http://127.0.0.1:5199/#map=14/43.69965/7.26196)或[西侧覆盖边缘](http://127.0.0.1:5199/#map=14/43.658/6.904)验证拖动、路线、高程和重复的 `No Data`。URL 的视图格式为 `#map=缩放/纬度/经度`，SDK 坐标数组则始终是 `[经度, 纬度]`。

## 5. 更新显示资源、核对构建依赖

地图使用的字体和地区名称可独立更新。制图容器外也可以在开发机用锁定的可选依赖组生成显示目录。以下命令假设已经缓存构建依赖，`.runtime/display-2` 尚不存在。

```sh
uv run --offline --locked --project services/map-manager --group builder python tools/prepare_display.py --cache .runtime/inputs --pin "$pin" --out .runtime/display-2
python -S tools/offline.py build-status --cache .runtime/inputs --maps .runtime/maps-1 --display .runtime/display-2
```

目录元数据必须成对提供。已知字体可以复用基线 WOFF2，源字体变化时执行离线转换。输出包含地区目录、字体、许可说明及 `display-sources.json`。使用 `MAP_DISPLAY_ROOT` 或 `createMapDataServer({ dataRoot, displayRoot })` 指向整个生成目录。服务在启动时校验清单、8 份输出和目录版本，拒绝不完整的清单、损坏文件、符号链接或目录联接。它只读取固定文件。切换显示目录后重启读取实例，再由宿主调用 `map.refreshCatalog()`。没有外置配置时使用随代码维护的基线字体和名称目录。

`build-status` 从地图 manifest 和显示来源记录中读取 `source_files`，逐个核对实际使用的本地对象。无关目录的版本变化不会让所有地图都重建。`current` 表示记录的依赖相符，`rebuild` 表示输入已更新或显示输出有损坏，`blocked` 表示输入缺失或损坏，`untracked` 表示没有足够的依赖记录。旧版显示记录的 `outputs` 为空时只有输入校验，请重新生成再供外置服务使用。地图本体完整性另用 `verify`、`active` 和读取服务的 `/readyz` 核对。修改制图算法或工具版本后应按运维策略重新生成，输入相同并不能排除算法变化。

管理服务也可在有网络的受信环境中配置 `MAP_SOURCE_PLAN` 与可写的 `MAP_SOURCE_CACHE`，通过[受鉴权接口](03-api-contract.md)读取允许的文件名，检查、下载和取消作业。全离线环境只需挂载已校验的只读缓存，启用 `MAP_BUILD_OFFLINE=1`，执行本地校验、影响分析与构建。CLI 和管理进程不要同时修改同一缓存。

## 6. 制作本地快照

仅地图的快照只需 `publish --maps .runtime/maps-1 --cache .runtime/map-feed`。完整运行套件另需读取服务依赖和当前 SDK 构建，准备机可先运行以下命令。

```sh
npm ci --prefix packages/map-sdk
npm ci --prefix services/map-data
npm run prepare:demo
python -S tools/offline.py publish --maps .runtime/maps-1 --cache .runtime/kit --kit --display .runtime/build-1/display
python -S tools/offline.py verify --cache .runtime/kit
python -S tools/offline.py bundle --cache .runtime/kit
```

导出只选择活动版本及允许的文件。不要改写已有版本的地图字节后沿用相同的版本号。发布目录和地图目录必须相互独立。`--kit` 会离线打包 npm SDK、带运行依赖的读取服务、Demo、显示资源及标准库更新工具 `tool/luduo.pyz`。不含 Node 可执行文件和管理服务。首次准备机需有 npm 依赖缓存。`--display` 必须配合 `--kit`。省略它会携带基线显示资源。

默认不导出制图原料。只有明确使用 `--sources` 才会把指定原料仓库的全部对象加入同一快照。建议把原料、运行套件和工具分别保存在独立缓存中。`bundle` 只封装当前索引引用的对象，返回索引摘要、整包摘要、字节数和 ZIP 路径。下一步按[离线安装说明](05-deployment.md)验证和部署。
