# 贡献指南

南北路多是可复用的地图组件。贡献应优先改善 SDK、只读服务、管理服务、地图包契约或验证工具，业务产品页面和特定宿主的账号模型应留在宿主项目。

## 开发环境

- Node 24.12 或更高版本
- Python 3.12
- uv
- 浏览器验收使用 Playwright Chromium

```sh
npm ci --prefix packages/map-sdk
npm ci --prefix services/map-data
uv sync --locked --project services/map-manager
```

根目录脚本提供统一入口。依赖仍由各子项目自己的清单和锁文件管理。

## 提交前检查

```sh
npm run test:contracts
npm run test:builder
npm run test:offline
npm run test:browser
npm run test:repository
npm run test:package
npm run test:update
npm run audit:repository
npm run guard:index
npm run guard:history
npm run audit:repository -- --index
git diff --check
```

新增行为先写失败测试，再实现最小改动。代码改动必须同步受影响文档，公开 API 变更需要写兼容说明。

## 数据和文件边界

**不提交任何数据包**，包括第三方原料、生成的地图、测试归档、地图索引、离线环境、安装程序和镜像。不要用 Git LFS 指针、改后缀或强制添加来提交数据。使用 `tests/fixtures` 或测试代码在临时目录生成合成数据。程序、构建步骤、来源配置和测试代码可入库，密钥与运行时状态排除在外。

在新检出中可执行 `npm run guard:install` 安装本仓库的提交前检查。工具不覆盖已有钩子或修改全局配置。有自定义钩子时可显式调用 `npm run guard:index`。`npm run guard:history -- origin/dev` 会检查此分支相对基线的提交，包括中途加入又删除的内容。CI 使用完整历史。已有界面字体和名称目录按固定摘要核对，更新后的字节通过外置目录部署。

默认审计当前工作树中的已跟踪文件和未忽略的新文件，`--index` 单独核对暂存区，CI 使用 `--head` 读取提交对象。三者各自检查地图数据、二进制、常见密钥格式、依赖清单和文档引用。请把本地地图包保留在被忽略的 `.runtime/` 下。审计只读，不清理运行时数据。管理服务依赖另用 `uv sync --locked --project services/map-manager` 核实。

README 的界面截图放在 `docs/screenshots/`，仅使用摩纳哥和法国蔚蓝海岸的局部视图，保留署名。审计只接受 `tools/audit_repository.py` 中按路径和 SHA-256 核准的原图。不要把 PNG 扩展名整体加入允许列表。

## Pull Request 内容

描述改动目的、影响的组件、兼容性、测试命令、浏览器验收结果和是否改变地图包格式。提交前确认没有版本号、地图数据或密钥的意外改动。
