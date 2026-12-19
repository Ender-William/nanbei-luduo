# 南北路多地图管理服务

管理服务负责地图包安装、拉取、构建、更新检查、回滚和审计。它与只读的 `map-data` 分开部署，SDK 和普通地图浏览器不需要调用管理端点。

## 启动

从仓库根目录运行。示例使用 PowerShell 7，管理地址只供授权操作人员访问。

```powershell
$env:MAP_DATA_ROOT = Join-Path (Get-Location) '.runtime/mapdata'
$env:MAP_STATE_ROOT = Join-Path (Get-Location) '.runtime/manager'
$env:MAP_ADMIN_TOKEN = Read-Host '输入本次部署的管理令牌' -MaskInput
uv run --locked --directory services/map-manager python -m luduo_manager
```

默认监听 `127.0.0.1:8082`。可用 `MAP_MANAGER_HOST`、`MAP_MANAGER_PORT` 调整监听地址。管理服务启动时会锁定地图根目录，避免两个写入进程同时切换同一区域。

## 状态探针

- `GET /healthz` 不需要令牌，只检查进程是否可以响应。
- `GET /readyz` 不需要令牌，检查管理状态库是否可以执行查询，并确认包目录已建立。
- 其他路径都需要 `Authorization: Bearer <MAP_ADMIN_TOKEN>`。

所有响应带 `X-Correlation-ID`。调用方传入由字母、数字、点、下划线或短横线组成的安全 ID 时，服务会沿用它。

## 管理边界

安装与回滚以完整地图包版本为单位。读取服务可以继续读取当前有效版本，直到管理服务完成原子切换。成品下载任务写入独立 SQLite 状态库，原料作业和制图记录保存在管理状态目录，审计记录保存操作者、目标区域和结果摘要。

生产部署应把管理服务放在管理网络，不把令牌交给浏览器普通用户。地图根目录写权限只授予管理服务，读取服务挂载同一目录的只读视图。

## 数据源与断网重建

- `MAP_ADMIN_TOKEN_FILE` 支持从私有文件注入管理令牌。`MAP_DATA_URL` 指向读取服务。两者共享地图目录，只有管理进程可写。
- `MAP_SOURCE_PLAN` 绑定受信的 TOML 原料清单。`MAP_SOURCE_CACHE` 默认位于状态目录的 `sources` 子目录。`GET /manage/map/sources/plan` 只列出逻辑文件名。
- `POST /manage/map/sources/check` 和 `/download` 默认处理完整计划。只更新部分原料时，发送 `{"select":["terrain/","osm/FR_PACA.osm.pbf"]}`，未选对象保持不变。按返回的 `id` 访问 `GET /manage/map/sources/{id}`。提交前可以请求 `POST /manage/map/sources/{id}/cancel`。
- `/verify` 和 `/impact` 可离线检查缓存与制品依赖。配置 `MAP_DISPLAY_ROOT` 可同时核对字体与地区目录。启用 `MAP_BUILD_OFFLINE=1` 后，制图需要可用的本地缓存和制图环境。读取或安装已有版本不需要制图依赖。
- [原料制作与更新](../../docs/04-offline-data.md)、[容器与卷配置](../../docs/05-deployment.md)、[请求与错误契约](../../docs/03-api-contract.md)。
