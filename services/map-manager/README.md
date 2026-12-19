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
