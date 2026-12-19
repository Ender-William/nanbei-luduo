---
covers:
  - docs
---

# 南北路多文档索引

## 组件定位

南北路多是可嵌入其他项目的离线 OSM 地图组件。浏览器 SDK 负责渲染和业务覆盖层，map-data 负责只读地图资源与检索，map-manager 负责受保护的地图包生命周期，Demo 只验证公开接口。仓库不提供地图数据包，运行数据由部署者准备。

## 文档地图

| 文档 | 适用读者 | 覆盖模块 |
| --- | --- | --- |
| [拆分计划与边界](01-osm-vector-extraction-plan.md) | 架构维护者、宿主项目维护者 | SDK、map-data、map-manager、Demo |
| [运行、更新与发布](02-runtime-and-release.md) | 使用者、部署者、发布者 | npm、HTTP、地图包、Docker、更新任务 |
| [API 契约](03-api-contract.md) | SDK 与服务集成者 | `packages/map-sdk`、`services/map-data`、`services/map-manager` |
| [原料与离线制图](04-offline-data.md) | 制图、数据维护人员 | 公开来源、原料清单、目录与字体、同源派生 |
| [离线安装与回退](05-deployment.md) | 部署人员、集成者 | 更新协议、容器镜像、Windows、介质与版本回退 |
| [文档维护约定](README.md) | 贡献者 | `docs/` |
| [安全边界](../SECURITY.md) | 部署者、贡献者 | 全仓库 |
| [贡献指南](../CONTRIBUTING.md) | 贡献者 | 全仓库 |
| [更新记录](../CHANGELOG.md) | 发布者、消费者 | 软件能力变化 |
| [地图管理服务说明](../services/map-manager/README.md) | 部署者、管理员 | `services/map-manager` |
| [Demo 说明](../apps/demo/README.md) | 集成者、维护者 | `apps/demo` |

## 术语

- **地图包**：一个区域的不可变版本目录，包含 manifest、MVT、检索索引及可选的 DEM。字体与图标可独立更新。
- **数据版本**：地图包的 `package_version`，与 SDK/API 软件版本独立。
- **覆盖目录**：读取服务根据已安装地图包返回的目录，SDK 按视口自动选择一个或多个包。
- **能力协商**：manifest 中的 `style_profiles`、`vector_layers` 和 `terrain` 字段，以及 SDK 对缺失能力的降级。
- **读服务**：`services/map-data`，只读访问地图包，不执行安装和更新。
- **管理服务**：`services/map-manager`，需要管理权限，执行安装、拉取、构建、检查和回滚。

## 模块覆盖

| 模块 | 事实来源 |
| --- | --- |
| SDK 公共入口、渲染、覆盖层 | `packages/map-sdk/src/index.ts` |
| 读取 API、目录、资源、检索 | `services/map-data/server.mjs`、`services/map-data/store.mjs` |
| 管理 API、任务和审计 | `services/map-manager/luduo_manager/api/`、`services/map-manager/luduo_manager/mapdata/` |
| 匿名获取、校验、断网部署 | `services/map-manager/luduo_sync/`、`tools/offline/` |
| Demo 代理和消费方式 | `apps/demo/` |

## 版本关系

SDK 的 npm 版本、HTTP API 版本和地图包数据版本分别管理。新增字段和方法优先保持旧消费者可用，地图包格式的破坏性变化需要独立迁移方案。
