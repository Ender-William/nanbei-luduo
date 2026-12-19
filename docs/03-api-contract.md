---
covers:
  - packages/map-sdk/src/service/client.ts
  - packages/map-sdk/src/service/response.ts
  - services/map-data/server.mjs
  - services/map-data/http-policy.mjs
  - services/map-data/package-catalog.mjs
  - services/map-data/mvt-layers.mjs
  - services/map-data/feature-at.mjs
  - services/map-data/search-db.mjs
  - services/map-data/search-order.mjs
  - services/map-data/search-store.mjs
  - services/map-data/tile-response.mjs
  - packages/map-sdk/src/webgl2/vector-map.ts
  - services/map-data/display.mjs
  - services/map-manager/luduo_manager/mapdata/osm_builder.py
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

## 兼容策略

- 旧 manifest 缺失能力字段时，读取服务补齐基础底图和默认样式能力。
- 新端点使用新增路径，不改变旧端点的 JSON 字段含义。
- 版本冲突使用 `409`，客户端应刷新目录后重新请求。
- 未安装区域、缺失可选地形和空覆盖使用明确的 `404` 或空结果，SDK 降级为无数据显示。
- 破坏性包格式变化需要新的包格式版本、迁移工具和回滚验证。
