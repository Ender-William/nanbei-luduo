# 南北路多地图读取服务

本服务提供区域目录、MVT 瓦片、离线字体与符号、地点检索、要素详情和部署状态探测。浏览器 SDK 通过 HTTP 访问，无需连接管理数据库。

在本目录使用 Node 24.12+ 运行 `npm ci` 和 `npm start`，默认监听 `http://127.0.0.1:8081`。开发样例包含北京、上海两个可检索地点。配置 `MAP_DATA_ROOT` 后服务读取磁盘区域包，空目录对应空目录清单。

区域包沿用 `pseudos-vector` 格式，包含 manifest、XYZ 矢量瓦片与 SQLite FTS5/RTree 检索索引，也支持旧包的 search.json。管理服务可在读进程运行期间安装新版并回滚。部署时为读取服务挂载只读地图卷，为管理服务挂载同一卷的可写视图。

- [HTTP 接口、配置与更新验收](../../docs/02-runtime-and-release.md)
- [区域包构建工具](tools/README.md)

运行 `npm test` 可验证目录、瓦片、检索、资源和部署配置。

镜像只复制读取服务运行时代码、目录元数据和字体资源。依赖安装关闭生命周期脚本。容器内以非特权用户运行，健康检查请求 `/readyz`。构建与更新工具在镜像外运行，地图包通过只读卷挂载至 `/data`。

`GET /healthz` 检查进程存活，`GET /readyz` 检查地图目录是否可以读取。空地图目录是合法的 ready 状态，SDK 会在没有覆盖的视口显示 `No Data`。目录扫描或 manifest 解析失败时 readiness 返回 `503 MAP_DATA_READY_503`。

挂载卷不可用时，存活探针仍可响应。坏包不影响同目录中正常包的读取。活动指针和单个清单各限 1 MiB，包内不跟随符号链接。独立进程只在错误日志中记录服务错误码、状态和关联 ID。详见[错误与版本约定](../../docs/03-api-contract.md)。

浏览器跨域访问默认关闭。部署到独立域名时设置 `MAP_DATA_CORS_ORIGIN`，值可以是一个来源或逗号分隔的来源列表，也可以使用 `*` 开放匿名读取。预检支持 `GET`、`HEAD` 和 `OPTIONS`，仅检索和要素查询允许 JSON `POST`。服务暴露 ETag、范围响应、包版本和关联 ID。跨域策略无法代替网关鉴权。

| 可选配置 | 默认值 | 用途 |
| --- | --- | --- |
| `MAP_DATA_CORS_HEADERS` | 空 | 逗号分隔的附加请求头名称。内置 Authorization、Content-Type、If-None-Match、If-Range、Range、X-Correlation-ID |
| `MAP_DATA_COMPRESSION` | `auto` | MVT 按客户端权重选择 br、gzip 或原始内容。设为 `br` 或 `gzip` 可限定压缩算法，`identity` 关闭压缩 |
| `MAP_DATA_TILE_CACHE_SECONDS` | `300` | MVT 和地形瓦片缓存时间，整数秒，最大 31536000。设为 0 返回 `no-store`，适用于不同用户读取不同数据的部署 |

## 独立资源目录

`MAP_DISPLAY_ROOT` 或 `createMapDataServer({dataRoot, displayRoot})` 可以读取 [prepare_display.py](../../tools/prepare_display.py) 在仓库外创建的目录，包含 `assets/`、`catalog/` 和 `display-sources.json`。启动时核验固定文件、输出摘要和修订号，配置无效会拒绝启动。每个实例持有自己的内存快照，更新目录需重启读取进程。前端随后调用 `map.refreshCatalog()`。地区目录、字体清单、字体和图标支持 HEAD 与条件请求。

浏览按实际地图覆盖自动匹配。`/v1/catalog/regions` 返回地区名称目录，`/v1/catalog` 返回本机可见的活动地图，`/v1/search` 和 `/v1/feature` 按位置跨包查询。浏览接口拒绝 `region` 选择参数。`layers=base` 可减少首屏传输，可选路线按需读取，详细参数见[API 契约](../../docs/03-api-contract.md)。
