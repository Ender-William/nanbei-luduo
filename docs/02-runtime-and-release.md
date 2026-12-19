---
covers:
  - tools/audit_repository.py
  - tools/preview.mjs
  - tests/browser_component.py
  - packages/map-sdk/scripts/viewport-budget.ts
  - services/map-data/tools/derive-package.mjs
  - services/map-data/tools/route-tiles.mjs
  - services/map-data/tools/overview.mjs
  - services/map-data/tools/extract_routes.py
  - services/map-data/tools/build_dem.py
  - services/map-data/tools/attach-dem.mjs
  - .github/workflows/map.yml
  - packages/map-sdk/src/service/client.ts
  - services/map-data
  - services/map-manager
  - tools/offline
  - tests/browser_readme.py
  - tests/theme_layers.py
  - tests/compose_smoke.py
  - tests/bundle_compose.py
  - apps/demo
---

# 运行、更新与发布

## 同源接入

宿主把读取服务的 `/v1/*` 放在自己的同源前缀下。例如将 `/maps/v1/*` 转发到只读服务的 `/v1/*`，SDK 使用 `new MapDataClient('/maps/v1')`。同一前缀下的两个探针对应 `/maps/healthz` 和 `/maps/readyz`。保留请求体、查询参数、压缩协商、ETag 和 Range。管理路由使用独立鉴权入口，只向管理进程开放地图卷写权限。

[Demo 代理](../apps/demo/server.mjs)可作为本地接入示例。若上游已挂在 `http://127.0.0.1:8081/maps`，将这个地址设为 `MAP_DATA_URL`，Demo 仍从同源 `/v1` 请求。服务地址不携带用户名、密码、查询参数或片段。代理不转发站点 Cookie，也不把上游 Set-Cookie 写回浏览器。只有显式启用的管理入口转发 Bearer 令牌。生产读取需鉴权时由宿主网关和 SDK 自定义请求头处理。

## SDK 及其消费方式

本机通过 `npm run dev` 先构建、离线安装，再启动 Demo。指定 `MAP_DATA_URL` 可连接独立服务，否则内置的只读服务依次选择 `MAP_DATA_ROOT`、已有的 `.runtime/mapdata` 或固定开发样例。使用 `PORT` 更改预览端口。`npm run test:browser` 会同步打包副本并比较 SDK 及 Worker 字节，避免旧文件掩盖问题。

性能验收在已运行的读取服务或 Demo 上执行。把 `MAP_DATA_URL` 设为不含 `/v1` 的服务地址，运行 `npm run bench:service` 测试各端点延迟，`npm run bench:viewport` 测试首视口瓦片流量。视口默认 3840×2160、z12、中心 7.42,43.73，可通过 `MAP_VIEWPORT_WIDTH`、`MAP_VIEWPORT_HEIGHT`、`MAP_VIEWPORT_ZOOM`、`MAP_VIEWPORT_CENTER` 修改。探针采用 SDK 的多包规划，合计 gzip 和未压缩 MVT 响应体。默认预算 1 MiB，可用 `MAP_VIEWPORT_BUDGET_BYTES` 调整。空视口无法证明预算达标，测试会返回非零退出码。

SDK 包名为 `nanbei-luduo-map-sdk`，保留迁入时的版本号 0.1.0。开发使用 Node 24.12+。构建生成 dist/index.js、dist/types 和 dist/assets 中的两个 Worker。npm 的 files 白名单、exports 和 prepack 定义发布边界。Worker 位置相对于模块 URL 解析，部署到子路径时保留 dist 目录结构。浏览器需要 WebGL2，使用内容安全策略的宿主需允许加载部署的 Worker、字体、SVG 及图标解码使用的 blob 图像。

`MapDataClient(baseUrl, optionsOrFetch?)` 负责目录、地点搜索、坐标要素详情、包能力和地形瓦片。把 `client.mapOptions()` 传给 `VectorMap`，或直接传 `canvas` 和 `baseUrl`。SDK 自行发现全部已安装数据，按当前视口、缩放层级和包范围请求瓦片。相邻包可以同时显示，重叠时较小覆盖范围优先，源层级不足时可放大显示。未覆盖的部分在画布上重复显示 `No Data`。图案随地图平移，目录确认有覆盖的区域在等待瓦片时保留底色。固定缩放平移时，已排好的文字、道路名称和图标跟随地理位置移动，仍可见的标注保留碰撞位置，新进入布局的符号短暂淡入。`onStatus.coverage` 的值为 `loading`、`covered`、`none`、`error` 或 `overlay`，`visibleTiles` 统计当前视口已载入的瓦片。注入的 fetch 同时用于瓦片、字形清单、字体与图标。token 续期由宿主在请求时处理。宿主还可以使用 `interactive: false`、`setView` 和 `onViewChange` 对接已有相机。独立 Demo 使用 SDK 自身的拖动、缩放和拾取。

| 图层用途 | SDK 方法 |
| --- | --- |
| 点与聚类 | setPointOverlayGroup、clearPointOverlayGroup、hitTestPointOverlay |
| 路线及节点 | setNetworkOverlayGroup |
| GeoJSON 面 | setGeoFillGroup |
| 热力、高亮 | setHeatmap、setSearchHighlights |
| 底图与视口 | refreshCatalog、onCatalogChange、onCoverageChange、setView、fitBounds、zoomAt、onViewChange、onFeatureClick、pick |
| OSM 地图能力 | MapDataClient.capabilities、MapDataClient.layers、setStyleProfile、setLayerEnabled、getLayerVisibility |
| 地形 | MapDataClient.terrainTile；VectorMap 在 `pitch > 0` 且包声明 terrain 时自动加载 DEM |
| 生命周期 | 构造时传入 canvas，调用 whenIdle 等待绘制完成，组件卸载时调用 destroy |

在有组织自己的 npm registry 的环境中，可以直接使用 npm pack 生成的 tarball。推送版号、包名所有权、registry 凭据及公开可见性由发布者管理。仓库的 CI 执行构建、打包和隔离安装；发布由维护者另行操作。

Demo 支持坐标链接 `/#map=缩放/纬度/经度`。使用[双包示例](04-offline-data.md)自行制图后，可通过 `/#map=16/43.7305/7.420` 查看交界区域，`/#map=14/43.658/6.904` 观察西侧覆盖边缘。全新检出不包含这两份地图。开发样例由代码生成，业务部署应明确配置数据目录。

默认流量测试与 SDK 默认图层一致。设置 `MAP_VIEWPORT_LAYERS=hiking,cycling,subway` 可以测量开启所有路线时的传输量。制作路线与小比例尺底图见[地图包构建工具](../services/map-data/tools/README.md)。

## 读取 API

基础地址默认为 `http://127.0.0.1:8081`。浏览器通常经宿主同源代理访问 /v1。直接运行 `node services/map-data/server.mjs`，未设置 MAP_DATA_ROOT 时返回固定开发样例。目录变量一经设置即使用文件模式，空目录返回空数组。生产镜像设置 MAP_DATA_ROOT=/data。services/docker-compose.yml 提供供同网络应用引用的内部只读服务，地图包位于 mapdata 卷。独立域名直连时设置 `MAP_DATA_CORS_ORIGIN`，默认不开放跨域。

| 方法及路径 | 功能 |
| --- | --- |
| GET /healthz、GET /readyz、GET /v1/catalog | 运行存活、目录 readiness 和已安装 manifests；目录 JSON 为 `{packages: [...]}`，可按 `bbox=西,南,东,北` 和 `z` 查询视口相交的包，未覆盖时数组为空 |
| GET /v1/packages/{region}/manifest | 区域范围、源层级、包版本、样式和署名 |
| GET /v1/packages/{region}/capabilities | 包声明的 `style_profiles`、`vector_layers` 和 `terrain` 能力 |
| GET /v1/packages/{region}/layers | 图层 ID、显示名称、来源和所需 MVT 属性；未声明的可选图层不会出现在结果中 |
| GET /v1/packages/{region}/tiles/{style}/{z}/{x}/{y}.mvt?v=版本 | XYZ 矢量瓦片，支持 ETag、304 与版本冲突 409；源层级内的稀疏空瓦片返回合法 MVT |
| GET /v1/packages/{region}/terrain/{z}/{x}/{y}.dem?v=版本 | Float32 little-endian 高程瓦片；DEM RGB 包使用 `.png`，未声明或缺少数据返回 404，版本过期返回 409 |
| POST /v1/search | 跨已安装区域检索，可传 q、category、limit、bbox、lon、lat、sort。按距离排序时传当前位置 |
| POST /v1/feature | 按 lon、lat、z 查询要素，可传 tolerance。服务自动匹配覆盖包及源层级，未覆盖时 region_code 与 feature 均为 null |
| GET /v1/fonts/manifest.json、GET /v1/fonts/{file}、GET /v1/sprite/{style}.svg | 本地字体及符号资源 |
| GET /v1/catalog/regions | 地区名称与元数据，可通过 MAP_DISPLAY_ROOT 更新。浏览时使用 /v1/catalog 的实际覆盖 |

检索与要素详情也支持 GET。旧调用迁移时，移除检索的 region 参数，将要素详情地址改为 `/v1/feature`。目录中的包标识用于寻址具体的瓦片资源。页面优先使用 POST。一般检索通过区域包的 SQLite FTS5/RTree 索引执行，旧包支持 search.json。浏览器内存内的小型自定义地点集合也可使用 SDK 的 LocalSearchClient。

## 启用更新

完成根 README 的 npm 安装步骤并运行 `npm run prepare:demo`。在仓库根目录打开三个 PowerShell 7 终端。读取服务与管理服务应使用同一个 MAP_DATA_ROOT **绝对路径**。Demo 通过 HTTP 访问服务。

```powershell
# 读取服务。空目录表示尚未安装地图。
$env:MAP_DATA_ROOT = Join-Path (Get-Location) '.runtime/mapdata'
[System.IO.Directory]::CreateDirectory($env:MAP_DATA_ROOT) | Out-Null
node services/map-data/server.mjs
```

```powershell
# 管理服务；独立的 SQLite 状态库和审计日志
$env:MAP_DATA_ROOT = Join-Path (Get-Location) '.runtime/mapdata'
$env:MAP_STATE_ROOT = Join-Path (Get-Location) '.runtime/manager'
$env:MAP_ADMIN_TOKEN = Read-Host '输入本次部署的管理令牌' -MaskInput
uv run --locked --directory services/map-manager python -m luduo_manager
```

```powershell
# Demo；管理令牌在需要更新时由操作者输入到页面
$env:MAP_MANAGER_URL = 'http://127.0.0.1:8082'
npm start --prefix apps/demo
```

管理端点使用 `Authorization: Bearer <令牌>`。每个包目录运行一个管理进程。读取服务只读挂载。Demo 只绑定回环地址；用于其他项目时，将内部服务置于项目自己的鉴权网关后。读者检索不需要持有管理令牌。管理服务的 `/healthz` 和 `/readyz` 不需要令牌，分别检查进程存活和状态库/包目录是否可用，所有管理响应带 `X-Correlation-ID`。

地图包 `manifest.json` 的能力字段如下。`style_profiles` 允许 `default`、`vehicle`、`outdoors` 等样式模式，`vector_layers` 的首版稳定 ID 包括 `base`、`hiking_routes`、`cycling_routes`、`transit`，terrain 使用 `float32` 或 `dem-rgb`，并声明 `/v1/packages/{region}/terrain/{z}/{x}/{y}.dem` 或 `.png`、`min_zoom`、`max_zoom`。旧包缺少新字段时会自动按基础底图和默认三种模式读取。地形文件统一放在包内 `terrain/{z}/{x}/{y}.dem` 或 `.png`，更新、回滚和 ZIP 校验将其作为同一个版本的一部分处理。包只有在 MVT 中实际提供对应专用图层和所需属性时，才应声明可选图层能力，读取服务和 Demo 会据此降级。

| 管理端点前缀 /manage/map | 方法与用途 |
| --- | --- |
| /vector-packages | GET 已安装详情；POST multipart 文件字段 file，可选 region。校验成功返回 201 |
| /vector-packages/{region}、/vector-package-rollback/{region} | DELETE 移除；POST 恢复前一版 |
| /vector-package-source | GET/PUT 成品 ZIP 来源。启用时填写带 {region_code} 或 {region_name} 的模板，可带 {version} |
| /vector-package-updates/check、/vector-package-updates、/vector-package-update-policy | POST 检查远端指纹；GET 最近结果；GET/PUT 定时检查策略。首次检查建立基线 |
| /vector-package-pulls | POST 传 region_code、region_name，可选 version、expected_checksum、scheduled_at；返回 202 和任务 ID。GET 查看队列、进度及结果 |
| /vector-package-pulls/{id}/pause、resume、retry | POST 暂停、恢复、重试成品包传输；下载分片和任务状态保存在本地 |
| /vector-package-builds、/vector-package-builds/{id} | POST 提交 PBF 构建，GET 列表或单任务；支持批次及并发设置。PBF 来源与成品 ZIP 模板独立配置 |

管理服务可用 `MAP_SOURCE_PLAN` 绑定原料计划，使用 `MAP_SOURCE_CACHE` 设置缓存。`/manage/map/sources` 提供受保护的异步检查、下载、离线校验、依赖分析及取消，详见[API 契约](03-api-contract.md)。设置 `MAP_BUILD_OFFLINE=1` 后，制图从本地缓存读取。相同输入的离线重建包含地址、路线和可选地形处理。安装已有 ZIP 无需制图环境。参阅[制图工具与原料](04-offline-data.md)以及[断网容器、Windows 与版本切换](05-deployment.md)。

### 版本交接

平铺旧包保持可读。首次安装可以直接使用区域目录。替换时完整校验暂存包，再把瓦片及索引放入不可变版本目录，通过原子替换区域下的 .active.json 发布。读取请求沿同一份 manifest 解析瓦片和索引。SDK 收到旧版本 409 时自动刷新目录。宿主从管理接口完成更新后可调用 `map.refreshCatalog()`，相机位置保持不变。每次内容变化使用新的 package_version。回滚和恢复所需的旧版本与归档留在磁盘；备份时保留整个地图根目录和管理状态目录。

### 离线演练

可以生成含真实 FTS5 索引的两个小型**合成**区域包。以下示例只写入 .runtime，适合验证界面与接口。

```powershell
node tests/fixtures/make-region.mjs .runtime/sample-A DEMO A
node tests/fixtures/make-region.mjs .runtime/sample-B DEMO B
Compress-Archive -Path .runtime/sample-A/* -DestinationPath .runtime/A.zip
Compress-Archive -Path .runtime/sample-B/* -DestinationPath .runtime/B.zip
```

在 Demo 的“地图更新”面板输入管理令牌并安装 A.zip，搜索 Park。安装 B.zip 后，页面确认当前版本为 B，搜索结果随之更新。点击“回滚上次导入”后再次搜索，可看到 A 的结果。

## 本地验收

`npm run audit:repository` 默认检查 Git 可见的源码，`-- --index` 和 `-- --head` 分别检查暂存区和当前提交。脚本位于 `tools/audit_repository.py`，可在没有本地工作笔记的检出目录直接运行。检查包含文件类型、地图数据标记、部分密钥格式、npm 依赖与锁的根包字段、uv 锁存在性和文档引用。依赖的完整解析仍由 `npm ci` 和 `uv sync --locked` 验证。

```sh
npm run test:contracts
npm run test:builder
npm run test:package
npm run test:update
npm run test:offline
uv run --with playwright python -m playwright install chromium
npm run test:browser
npm run test:repository
npm run audit:repository
npm run guard:index
npm run guard:history
```

使用 `CHROME_PATH` 可选择本机 Chromium。`test:browser` 以真实浏览器验证双包拖动、无覆盖平铺、字体、WebGL 上下文恢复、桌面与移动布局、搜索竞态和宿主卸载。另在隔离 npm 消费目录执行打包后的 README 示例，临时生成三种路线，按图层检查请求和画面变化。设置 `LUDUO_TEST_MAPS` 和 `LUDUO_TEST_DISPLAY` 为[双包制图示例](04-offline-data.md)生成的绝对路径时，`tests/browser_readme.py` 额外验证摩纳哥地点和倾斜视图高程。正常 CI 使用合成数据。

`test:builder` 在单独的 builder 依赖组中验证路线提取和字体转换。`test:update` 检查 SQLite 索引保持打开时的换版、无效 ZIP、旧版本 409、回滚、HTTP HEAD 和队列下载。`test:offline` 使用程序生成的地图和本地回环服务器，验证独立更新工具、整包与增量更新。`guard:history` 还可添加 `-- origin/dev` 仅扫描当前分支相对该提交新增的历史。

根目录 [README 图库](../README.md#更多截图)使用本地 Demo 的实景截图。图片仅作界面说明，独立于 npm 工件、离线运行套件和服务镜像。`audit:repository` 按路径和摘要逐张检查，不允许在图片目录存放瓦片或其他数据文件。

### 已有镜像的部署验证

先按[制图环境](04-offline-data.md)准备本机镜像，默认标签为 `local`。基础测试只用临时合成区域，`--sources` 需要含 `osm/MC.osm.pbf`、参考图层和对应地形的缓存。指定 `--display` 同时检查外置字体及地区目录。直挂测试需要准备机生成的 `--kit` ZIP 及可信整包 SHA-256。

```sh
npm run test:compose
npm run test:compose -- --sources .runtime/inputs --display .runtime/build-1/display
npm run test:bundle -- --archive "$KIT_ZIP" --sha256 "$ZIP_SHA"
```

这些脚本在独立临时 Compose 项目中检查读取、授权、换版、重启、回退和只读介质入口。生产切换前仍需在目标主机核对权限、资源、端口、数据有效范围和署名。
