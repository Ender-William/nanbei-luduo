# 南北路多地图读取服务

本服务提供区域目录、MVT 瓦片、离线字体与符号、地点检索和要素详情。浏览器 SDK 通过 HTTP 访问，无需连接管理数据库。

在本目录使用 Node 24.12+ 运行 `npm ci` 和 `npm start`，默认监听 `http://127.0.0.1:8081`。开发样例包含北京、上海两个可检索地点。配置 `MAP_DATA_ROOT` 后服务读取磁盘区域包，空目录对应空目录清单。

区域包沿用 `pseudos-vector` 格式，包含 manifest、XYZ 矢量瓦片与 SQLite FTS5/RTree 检索索引，也支持旧包的 search.json。管理服务可在读进程运行期间安装新版并回滚。部署时为读取服务挂载只读地图卷，为管理服务挂载同一卷的可写视图。

- [HTTP 接口、配置与更新验收](../../docs/02-runtime-and-release.md)
- [区域包构建工具](tools/README.md)

运行 `npm test` 可验证目录、瓦片、检索、资源和部署配置。
