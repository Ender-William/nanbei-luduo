# nanbei-luduo-map-sdk

用于 OSM 区域矢量包的浏览器 WebGL2 渲染器。发布包提供 ESM、TypeScript 声明和模块 Worker。包中不含地图数据。读取服务可以部署在应用的同源代理后。

```js
import { MapDataClient, VectorMap } from 'nanbei-luduo-map-sdk'

const client = new MapDataClient('/v1')
const map = new VectorMap({
  canvas: document.querySelector('canvas'),
  ...client.mapOptions(),
})
const { results } = await client.search({ q: '北京' })
if (results.length) map.setView({ center: [results[0].lon, results[0].lat], zoom: 10 })
// 卸载页面时调用 map.destroy()
```

画布须设置可见宽高。SDK 自行发现已安装的地图，拖动时按视口请求覆盖范围内的瓦片。跨包边界可同时显示两侧数据，没有地图包覆盖的部分会平铺 `No Data`，拖动时跟随地图移动。相同缩放下，仍在视口内的地名、道路名和图标保留原有位置，新出现的标注淡入。调用 `map.refreshCatalog()` 可以在导入或回滚后重新发现数据，保留当前位置。`onCatalogChange` 提供署名等元数据，`onStatus` 提供当前视口的 `coverage` 和 `visibleTiles`。宿主负责显示目录中的 attribution，可通过构造 MapDataClient 的第二个参数注入带鉴权的 fetch。VectorMap 支持受控相机、点位聚类、线网、面、热力和搜索高亮。实例销毁时释放监听器、Worker 和 GPU 资源。

维护者使用 Node 24.12+、npm ci、npm test 和 npm pack。prepack 自动构建发布产物。渲染依赖已随 ESM 和 Worker 打包，其他项目可直接使用 `npm install --offline ./nanbei-luduo-map-sdk-0.1.0.tgz`。首次正式发布时应核对包名和 registry 权限。

## 读取客户端

`catalog({ bbox, zoom })` 支持空间过滤。运维诊断可通过结果中的代码查询 `manifest`、`capabilities`、`layers` 和 `terrainTile`。地图浏览、`search` 与 `feature` 根据坐标和范围工作。拾取未覆盖位置时 `feature` 和包标识均为 `null`。`health` 和 `ready` 分别检查存活与就绪。

`new MapDataClient('/maps/v1', { headers, fetchImpl, token })` 适用于带路径前缀的代理和应用自己的读取权限。状态探针使用 `/maps/healthz` 和 `/maps/readyz`。单次请求可传 `RequestInit`，包含 `signal` 和覆盖默认值的请求头。已有 Authorization 时不会再写入 token。`MapDataError` 携带状态、错误码、详情及关联 ID。网络失败为 `MAP_DATA_NETWORK`，无效响应为 `MAP_DATA_INVALID_RESPONSE`。
