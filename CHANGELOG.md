# 更新记录

## Unreleased

- SDK 支持覆盖变化、等待绘制完成、视口适配、手势锚点、正交地形投影与高程读取。改进同级平移时的标注、图标和 WebGL 资源管理。
- 增强 `MapDataClient` 的服务契约，支持结构化 `MapDataError`、鉴权请求头、视口目录查询、manifest 和状态探针。
- 增加 `VectorMap` 默认请求头、资源鉴权、生命周期事件和可取消的目录、能力、搜索与要素请求。
- 为 map-data 增加 readiness、关联 ID 和安全的错误追踪响应头。
- 为 map-data 增加显式配置的 CORS、浏览器预检和正确合并的缓存 `Vary` 响应头。
- 补齐 `feature()` 的区域、版本、瓦片和查询结果类型，并让俯仰角变化触发 `viewchange` 事件。
- 去重 `VectorMap` 的重复 status 通知，减少连续交互时宿主无效更新。

版本号由维护者在独立发布提交中更新。地图包版本与软件版本分开记录。
