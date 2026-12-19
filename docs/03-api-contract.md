---
covers:
  - packages/map-sdk/src/service/client.ts
  - packages/map-sdk/src/service/response.ts
  - services/map-data/server.mjs
  - services/map-data/http-policy.mjs
  - services/map-data/package-catalog.mjs
  - services/map-data/mvt-layers.mjs
  - packages/map-sdk/src/core/tile-resources.ts
  - services/map-data/feature-at.mjs
  - services/map-data/search-db.mjs
  - services/map-data/search-order.mjs
  - services/map-data/search-store.mjs
  - services/map-data/tile-response.mjs
  - packages/map-sdk/src/webgl2/vector-map.ts
  - packages/map-sdk/src/core/terrain-field.ts
  - packages/map-sdk/src/text/map-fonts.ts
  - services/map-data/display.mjs
  - services/map-manager/luduo_manager/mapdata/source_jobs.py
  - services/map-manager/luduo_manager/mapdata/osm_builder.py
  - services/map-manager/luduo_sync
  - services/map-manager/luduo_manager/api
---

# SDK 与服务 API 契约

本文描述南北路多作为组件时的稳定边界。实现以 `packages/map-sdk/src/service/client.ts`、`services/map-data/server.mjs` 和 `services/map-manager/luduo_manager/api/` 为准。

## SDK 服务客户端

```ts
const client = new MapDataClient('/v1')

const packages = await client.catalog({
  bbox: [7, 43, 8, 44],
  zoom: 12,
})
const visible = packages.map(p => p.region_name)
const health = await client.health()
const ready = await client.ready()
```

`MapDataClient` 支持旧的第二参数 `fetchImpl` 形式。新形式可以同时配置 `fetchImpl`、`token` 和默认请求头。`mapOptions()` 返回的连接配置可以直接传给 `VectorMap`。目录、manifest、能力、图层、搜索和要素请求接受 `RequestInit`，宿主可以使用 `AbortSignal` 取消请求。

`feature()` 的返回类型 `FeatureQueryResult` 保留服务端的 `region_code`、`package_version`、`style`、源瓦片和查询参数。命中的 `MapDataFeature` 具有 `id`、`layer`、`geometry_type`、`properties` 和 `tile`。属性值为字符串、数字、布尔值或 null。未覆盖位置返回空包信息及 `feature: null`，无需先选择区域。

`search({ q, category, bbox, lon, lat, sort, limit })` 支持按地名、别名、类别和范围查找。中心点的经纬度必须成对传入。`sort: 'distance'` 需要中心点，使用球面距离排序，`distance_km` 保留两位小数。默认返回 10 条，最多 100 条。相同地点来自重叠包时优先保留覆盖区域较小的包，规则与要素查询一致。若范围内所有已声明的索引均损坏或过期，服务返回 `503 MAP_DATA_SEARCH_503`。确实没有匹配项时返回空数组。

要素容差以视图层级的 4096 单位瓦片为参考，服务根据各图层的实际 extent 和超出原生层级的倍数换算。经度 180° 和 −180° 采用同一个西界瓦片。

`search()` 以 `PlaceQueryResult` 返回 `results` 和可选的检索元数据。结果可包含 `region_name`、`aliases`、`layer`、`source_class`、`rank` 和有中心坐标时的 `distance_km`。状态探针的 `MapServiceHealth.checks` 保留每项检查的状态。

## SDK 相机、状态与生命周期

`VectorMap` 只需要宿主的画布和读取连接。初始化支持 `initialView`、`interactive`、`theme`、`styleProfile`、`layers` 等选项。浏览、检索与拾取都依据位置，不接受指定地图包的 `region` 选项。`getVisiblePackages()` 返回当前视口的包元信息副本，适用于动态署名和能力提示。`onCatalogChange` 接收整个目录，`onCoverageChange` 只在参与当前视口的包变化时触发。

| 方法 | 单位或约定 |
| --- | --- |
| `setView({center, zoom, bearing, pitch})` | 接受部分字段。中心为 `[经度, 纬度]`，旋转与倾角以度为单位，倾角限制在 0 到 85 度。 |
| `zoomAt(delta, from, to?)`、`panByPixels(dx, dy)` | 画布内 CSS 像素。`from` 和 `to` 支持双指缩放中心的移动。 |
| `fitBounds(bounds, options?)` | 西、南、东、北。`padding` 可传统一像素值或四边对象，可指定 `maxZoom`。 |
| `project(point)`、`unproject(pixel)`、`pick(point, tolerancePx?)` | 投影、反算和拾取使用当前表面。拾取默认容差 8 个 CSS 像素。 |
| `getElevation(point)` | 返回已加载的米制高度，当前未加载返回 `null`。平视不主动获取 DEM。 |
| `refreshCatalog()`、`whenIdle({signal, timeoutMs})` | 前者重新发现地图与显示资源，保留视图。后者等待资源和帧队列完成，返回 `VectorMapStatus`，默认超时 30 秒，0 关闭超时。超时为 `TimeoutError`，实例销毁时未完成的等待以 `AbortError` 结束。 |

`on(event, listener)` 返回取消函数，也可用 `off` 移除。事件包括 `viewchange`、`catalogchange`、`coveragechange`、`featureclick`、`contextlost`、`contextrestored`、`status`、`error`、`destroy`。状态由 `coverage`、`plannedTiles`、`visibleTiles`、`loadedTiles` 和 `errors` 构成。`status` 仅在数值变化时发出。`coverage` 可为 `loading`、`covered`、`none`、`error` 或 `overlay`。无覆盖是正常结果，资源失败应另查错误。传统回调继续兼容。具体接入见[打包示例](../packages/map-sdk/README.md)。

网络错误统一抛出 `MapDataError`，包含 `status`、`code`、`details` 和服务返回的 `correlationId`。宿主可以据此区分缺包、版本冲突、鉴权失败和临时服务错误。

连接失败对应 `MAP_DATA_NETWORK` 和状态 0，收到无法解析或结构异常的 JSON 对应 `MAP_DATA_INVALID_RESPONSE` 和原 HTTP 状态。取消或超时保留原始异常。单次调用的请求头优先于默认请求头，只有两者都没有设置 Authorization 时才采用 `token`。当基础路径为 `/maps/v1` 时，探针位于 `/maps/healthz` 与 `/maps/readyz`，地形模板也会保留 `/maps` 前缀。地图包不能指定其他请求域名。

## 只读服务

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/healthz` | 进程存活和基本服务信息 |
| GET | `/readyz` | 目录依赖是否可以被读取，成功返回 `status: ready` |
| GET | `/v1/catalog` | 返回所有已安装包，支持 `bbox=西,南,东,北` 和 `z` |
| GET | `/v1/catalog/regions` | 地区名称与目录修订号，独立于已安装数据 |
| GET | `/v1/packages/{region}/manifest` | 读取一个地图包 manifest |
| GET | `/v1/packages/{region}/capabilities` | 读取样式、矢量图层和地形能力 |
| GET | `/v1/packages/{region}/layers` | 读取可用图层及所需属性 |
| GET | `/v1/packages/{region}/tiles/{style}/{z}/{x}/{y}.mvt` | 读取 MVT，支持 ETag、范围请求和版本冲突检查 |
| GET | `/v1/packages/{region}/terrain/{z}/{x}/{y}.dem` 或 `.png` | 读取可选地形瓦片 |
| POST/GET | `/v1/search` | 跨包地点和地址检索 |
| POST/GET | `/v1/feature` | 按坐标和层级读取附近地图要素 |
| GET | `/v1/fonts/*`、`/v1/sprite/*` | 读取渲染资源 |

`/readyz` 可以在地图目录为空时返回 ready。空目录是合法部署状态，SDK 会显示 `No Data`。目录扫描或 manifest 解析失败时返回 `503 MAP_DATA_READY_503`。

`/healthz` 不访问挂载卷，`packages` 为最近一次成功扫描时的数量，首次扫描前为 0。读取服务按请求固定活动版本。若挂载消失或所有可见包均损坏，目录、检索和要素接口返回 `503 MAP_DATA_CATALOG_503`。部分包异常时，目录仍返回有效包，就绪探针报告故障。进程内创建服务时可传入 `onError({ status, code, correlationId })` 接收 5xx 诊断信息。

请求 MVT 和 DEM 时建议始终带上 `?v=package_version`。活动版本改变后先返回 `409 MAP_DATA_VERSION_409`，即使旧路径在新版本里已经不存在。DEM 只接受对应数据格式的后缀。非 ASCII 包版本在 `X-Map-Package-Version` 中采用百分号编码，JSON 清单保留原文。

读取服务默认不启用跨域。独立域名部署时通过 `MAP_DATA_CORS_ORIGIN` 配置允许的来源，多个来源使用逗号分隔。浏览器预检使用 `OPTIONS`，服务会暴露 `ETag`、范围响应、包版本和 `X-Correlation-ID`，便于 SDK 缓存和诊断。

跨域 JSON POST 仅适用于检索和要素查询。自定义请求头通过 `MAP_DATA_CORS_HEADERS` 追加。MVT 按 `Accept-Encoding` 计算不同的 ETag，条件 GET 支持 `If-None-Match`。原始字节支持单段 `Range` 和 `If-Range`，有效范围返回 206，超界返回 416，旧标签返回全量 200。多个范围按全量处理。压缩和缓存配置见[读取服务说明](../services/map-data/README.md)。

若目录包声明 `layer_filter: true`，MVT 路径支持可选的 `layers` 参数。省略时读取完整瓦片，`layers=base` 只读取底图，`layers=cycling_routes,transit` 读取指定主题。可用名称包括 base、hiking_routes、cycling_routes、transit 和旧包的 subway。没有相应内容时返回可解码的空瓦片。SDK 按 `layer_min_zoom` 和图层开关调度，优先加载底图，重新开启图层时复用缓存。连接旧版服务时读取完整 MVT 并在浏览器内筛选。

显示资源、目录和字体清单支持 `HEAD`、`ETag` 与 `If-None-Match`。字体清单 `faces[].sha256` 标识实际字节。带 `?sha256=` 且匹配当前字体时允许长期缓存，不匹配返回 409，未固定摘要的地址要求重新验证。SDK 在支持 Web Crypto 的上下文额外校验下载字节。`/v1/catalog`、`/v1/search` 和 `/v1/feature` 的 `region` 参数返回 400。瓦片路径中的包代码仅用于寻址。

## 管理服务

管理服务端点使用 `/manage/map` 前缀，需要 `Authorization: Bearer <token>`，并通过统一响应信封返回 `data` 或 `error`。安装、拉取、PBF 构建、更新检查和回滚都属于宿主部署层能力，SDK 不直接调用管理端点。

管理服务的 `GET /healthz` 和 `GET /readyz` 不需要令牌，分别用于进程存活和状态库/包目录检查。管理端点响应带 `X-Correlation-ID`，健康探针不会暴露令牌、状态库路径或地图根目录的绝对路径。

管理服务必须与读取服务使用同一个地图根目录。读取服务挂载只读视图，管理服务拥有写权限。管理服务完成包切换后，宿主调用 `VectorMap.refreshCatalog()` 重新发现当前视口覆盖。

### 原料更新作业

前缀为 `/manage/map/sources`。管理员应先指定本地 `MAP_SOURCE_PLAN` 和 `MAP_SOURCE_CACHE`。更新请求只允许选择计划中已定义的文件，不能从浏览器提交下载地址。鉴权只用于本地管理服务，不会随原料下载发送给上游。

| 方法与后缀 | 返回与行为 |
| --- | --- |
| `GET` 根路径 | `configured`、`running` 和最近 20 条任务摘要 `jobs` |
| `GET /plan` | `paths` 字符串数组，只列逻辑路径，不访问上游 |
| `POST /check` | 检查原料和上游版本，返回 202 与任务记录 |
| `POST /download` | 下载并核验对象，成功后原子切换缓存索引 |
| `POST /verify` | 离线校验当前索引和对象，无需远程计划 |
| `POST /impact` | 离线比较地图与显示资源实际使用的输入，显示资源同时列出已记录的输出摘要校验 |
| `GET /{id}` | 任务详情，完成后查看 `items` 或 `sha256`，失败时查看 `error` |
| `POST /{id}/cancel` | 仅检查和下载在写入索引前可请求取消，确认受理返回 202，不能取消时返回 409 |

四种作业都可用空请求体提交。仅 `check` 和 `download` 还可接受 `application/json` 对象，例如 `{"select":["osm/","terrain/","catalog/countries.json"]}`。最多 256 条，正文上限 64 KiB。目录前缀必须以斜线结尾，空数组和计划外的路径会被拒绝。分项更新保留未选条目，全量下载按整个计划重建索引。`verify`、`impact` 和 `cancel` 均使用空请求体。管理接口不接受查询串指定来源。

一次只运行一个原料作业。`status` 可为 `queued`、`running`、`completed`、`canceled` 或 `failed`。下载时可读取 `current`、`current_bytes`、`current_size`、`completed` 和 `total`。收到 `cancel_requested` 后等待终态，已经进入 `committing` 时拒绝取消。进程重启会将未完成作业标记为失败，再次提交可复用已校验内容及有效断点。原料检查出现不可达来源时任务失败，但 `items` 仍列出各项结果。

`POST /manage/map/vector-package-builds` 接受 `offline: true`，或由服务端 `MAP_BUILD_OFFLINE=1` 强制使用本地原料。此模式不能同时指定 `osm_url` 或 `source_root`。通过 `source_index_sha256` 锁定输入快照，`source_code` 选择共用 PBF，`bounds` 使用逗号分隔的西、南、东、北，`compact_overviews` 选择概览优化。生成高程时传入 `terrain_attribution` 和边界，可选 `terrain_floor` 以米设置高程下限。缺少必需原料时任务失败，不回退到公网。详见[原料计划与检查](04-offline-data.md)。

## 错误码与诊断

只读服务错误响应统一为 `{ "error": { "code": "...", "message": "..." } }`，响应同时带有 `X-Correlation-ID`。常用错误码如下。

| 错误码 | HTTP | 含义 | SDK 处理建议 |
| --- | ---: | --- | --- |
| `MAP_DATA_400` | 400 | 查询、坐标或瓦片参数不合法 | 修正请求参数 |
| `MAP_DATA_404` | 404 | 资源不存在 | 对地图覆盖缺失显示 `No Data` |
| `MAP_DATA_PACKAGE_404` | 404 | 区域包未安装或已移除 | 刷新目录并保持无数据状态 |
| `MAP_DATA_TILE_404` | 404 | 区域包内没有对应瓦片 | 使用空 MVT 或跳过本瓦片 |
| `MAP_DATA_TERRAIN_404` | 404 | 区域包没有地形能力或瓦片 | 禁用地形并保留矢量底图 |
| `MAP_DATA_VERSION_409` | 409 | 请求版本已过期 | 刷新目录后重新请求 |
| `MAP_DATA_READY_503` | 503 | 地图目录暂时不可读取 | 等待服务就绪后重试 |
| `MAP_DATA_CATALOG_503` | 503 | 没有可用目录或挂载异常 | 检查服务就绪状态 |
| `MAP_DATA_SEARCH_503` | 503 | 范围内已声明的检索索引均不可用 | 检查索引和数据版本 |
| `MAP_DATA_500` | 500 | 服务内部错误 | 记录关联 ID 并按宿主策略重试 |

管理服务使用 `AUTH_REQUIRED`、`MAP_3301`、`MAP_3302`、`MAP_3303`、`MAP_3307`、`MAP_3309`、`MAP_3311` 和 `MAP_3312` 表示鉴权、参数、包状态、依赖、体积、更新检查和回滚结果。管理任务的 `details` 只描述可操作原因，不返回本地绝对路径或令牌。

原料管理请求参数错误返回 `MAP_SOURCE_INPUT`，计划或配置问题返回 `MAP_SOURCE_CONFIG`，两者均为 400。不存在的任务返回 404 `MAP_SOURCE_NOT_FOUND`。并发写入或不能取消时返回 409 `MAP_SOURCE_BUSY`。

## 兼容策略

- 旧 manifest 缺失能力字段时，读取服务补齐基础底图和默认样式能力。
- 新端点使用新增路径，不改变旧端点的 JSON 字段含义。
- 版本冲突使用 `409`，客户端应刷新目录后重新请求。
- 未安装区域、缺失可选地形和空覆盖使用明确的 `404` 或空结果，SDK 降级为无数据显示。
- 破坏性包格式变化需要新的包格式版本、迁移工具和回滚验证。
