# nanbei-luduo-map-sdk

南北路多的浏览器地图 SDK，使用 WebGL2 绘制离线 OSM 矢量瓦片。npm 工件提供 ESM、TypeScript 声明、瓦片和搜索 Worker。**SDK 不含地图数据，也没有默认公网地图服务**。使用者自行部署兼容的读取 API，管理令牌仅留在受信任的管理环境中。

## 安装与首次绘制

可从本地 npm 工件离线安装。生产构建应保留入口引用的 Worker 文件和相对路径，并允许浏览器加载同源模块 Worker。浏览器需要 WebGL2、Canvas 2D 和 FontFace 支持。

```sh
npm install --offline ./nanbei-luduo-map-sdk-0.1.0.tgz
```

为画布指定可见宽高。在页面中准备 `<canvas id="map" style="width:100%;height:480px"></canvas>` 和用于署名的 `<small id="credits"></small>`。以下示例通过同源的 `/v1` 访问读取服务。示例中心位于摩纳哥，接入时可改为宿主所需位置。

```js
import { MapDataClient, VectorMap } from 'nanbei-luduo-map-sdk'

const client = new MapDataClient('/v1')
const credits = document.querySelector('#credits')
const map = new VectorMap({
  canvas: document.querySelector('#map'),
  ...client.mapOptions(),
  initialView: { center: [7.420, 43.7305], zoom: 16 },
  onCoverageChange(packages) {
    const names = packages.map(p => p.attribution).filter(Boolean)
    credits.textContent = [...new Set(names)].join(' · ')
  },
  onError(error) { console.warn(error.message) },
})

const unsubscribe = map.on('featureclick', hit => console.log(hit))
const status = await map.whenIdle({ timeoutMs: 15000 })
if (status.errors) console.warn('有瓦片加载失败', status.errors)

// 在宿主组件卸载回调中执行
function dispose() {
  unsubscribe()
  map.destroy()
}
```

SDK 按视口自动发现数据，跨包时可同时绘制两侧内容。空白区域平铺 `No Data`。同级平移复用可见标注的位置。`coveragechange` 返回当前视口涉及的地图元数据，`catalogchange` 返回目录。宿主应根据实际来源显示署名、许可链接和必要的第三方说明，并为加载失败提供重试入口。

## 常用操作

```js
const [lon, lat] = map.getView().center
const { results } = await client.search({ q: 'Casino', lon, lat, sort: 'distance', limit: 5 })
if (results.length) map.setView({ center: [results[0].lon, results[0].lat], zoom: 16 })
map.setStyleProfile('outdoors')
map.setLayerEnabled('hiking', true)
map.setView({ pitch: 35, bearing: 15 })
await map.whenIdle()
const elevation = map.getElevation(map.getView().center)
```

| 操作 | 约定 |
| --- | --- |
| 相机 | 坐标顺序为经度、纬度。`project`、`unproject`、`panByPixels` 和 `zoomAt` 使用画布内的 CSS 像素。`fitBounds([west, south, east, north], { padding: 32, maxZoom: 16 })` 支持分边留白。 |
| 样式与路线 | `setTheme` 接受 `light`、`dark`。`setStyleProfile` 接受 `default`、`vehicle`、`outdoors`。`setLayerEnabled` 控制 `hiking`、`cycling`、`subway`。`subway` 是公共交通叠加层，具体内容取决于当地数据。 |
| 地形 | `pitch` 为倾角，带高程数据的区域可绘制正交起伏和明暗。`getElevation([lon, lat])` 读取已加载高程，单位米。没有高程时返回 `null`。 |
| 业务图层 | `setPointOverlayGroup`、`setNetworkOverlayGroup`、`setGeoFillGroup`、`setHeatmap` 和 `setSearchHighlights` 可组合使用。`overlay: true` 只绘制业务覆盖层。 |
| 更新 | 服务更新或回滚后调用 `await map.refreshCatalog()` 重新发现地图、字体与图标，保留相机位置。等待绘制稳定再调用 `await map.whenIdle()`。 |
| 生命周期 | `on` 返回取消订阅函数，支持 `viewchange`、`catalogchange`、`coveragechange`、`featureclick`、`status`、`error`、`contextlost`、`contextrestored`、`destroy`。`destroy()` 释放请求、监听、字体、Worker 和 GPU 资源。 |

`getStatus()` 返回 `coverage`、`plannedTiles`、`visibleTiles`、`loadedTiles` 和 `errors`。`whenIdle({ signal, timeoutMs })` 等待目录、显示资源、瓦片和绘制队列完成，默认超时 30 秒。检查返回的 `coverage` 和 `errors` 可以区分无覆盖、错误和正常完成。超时抛出 `TimeoutError`，取消保留信号的原因。

## 读取客户端

`catalog({ bbox, zoom })` 支持空间过滤。运维诊断可通过结果中的代码查询 `manifest`、`capabilities`、`layers` 和 `terrainTile`。地图浏览、`search` 与 `feature` 根据坐标和范围工作。拾取未覆盖位置时 `feature` 和包标识均为 `null`。`health` 和 `ready` 分别检查存活与就绪。

`new MapDataClient('/maps/v1', { headers, fetchImpl, token })` 适用于带路径前缀的代理和应用自己的读取权限。状态探针使用 `/maps/healthz` 和 `/maps/readyz`。单次请求可传 `RequestInit`，包含 `signal` 和覆盖默认值的请求头。已有 Authorization 时不会再写入 token。`MapDataError` 携带状态、错误码、详情及关联 ID。网络失败为 `MAP_DATA_NETWORK`，无效响应为 `MAP_DATA_INVALID_RESPONSE`。

维护者在本目录使用 Node 24.12+ 和 npm，运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run test:package` 和 `npm pack`。`prepack` 自动构建。发布前核对包名、registry 权限、文件清单和第三方声明。
