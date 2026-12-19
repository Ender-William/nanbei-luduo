---
covers:
  - services/map-manager/luduo_sync
  - tools/offline.py
  - tools/offline
  - tools/publish_tools.py
  - tests/bundle_compose.py
  - tests/windows_smoke.ps1
  - tests/compose_smoke.py
  - tests/offline_smoke.py
---

# 离线安装、检查与回退

组件不附带地图包。下文所称准备机、更新源和离线介质均由部署方自行维护。首次制图请阅读[原料与制图](04-offline-data.md)。本地数据源应与源码、npm 仓库、管理状态库分开。请为每个离线环境保留上一份可信介质和充足磁盘空间。

## 选用部署方式

| 使用目标 | 准备机提供 | 目标机需要 |
| --- | --- | --- |
| 嵌入地图 | SDK 的 npm 工件、自己部署的读取 API | WebGL2 浏览器、宿主前端工程 |
| 已有读取进程 | 仅地图的快照 | 将 `MAP_DATA_ROOT` 指向当前版本下的 `mapdata` 目录 |
| 完整只读演示与服务 | `publish --kit` 生成的快照 | Python 3.11+ 用于安装，Node 24.12+ 用于启动。无需 npm 联网 |
| Windows x64 便携验证 | `windows` 制作的完整 ZIP | 确认摘要，解压后运行 `start.cmd` 或 `api.cmd` |
| Linux amd64 直挂 ZIP | 容器镜像、Compose 入口和整份套件 ZIP | Docker 与 Compose v2，足够容纳解压内容的内存 |
| 修改地图或断网重建 | 独立管理镜像或制图镜像、管理令牌及原料快照 | 可写地图卷与状态卷、只读原料卷。只读部署不需要管理服务 |

命令行示例以仓库根目录为起点。仅需同步、安装、核验与回退时，也可把 `python -S tools/offline.py` 换成 `python -S /trusted/luduo.pyz`。先核对工具本身的摘要再运行。套件内的 CLI 不携带制图源码、外部运行环境和原料配置。`--kit` 的制作在源码工作区完成。

## 1. 检查更新与获取文件

准备机上将[已制作的本地快照](04-offline-data.md)挂到回环地址。命令保持前台运行，使用另一个终端访问。它只允许读当前索引、被引用对象和与索引匹配的整包，没有目录遍历接口或上传入口。

```sh
python -S tools/offline.py serve --cache .runtime/kit --port 5198
```

| URL | 内容 |
| --- | --- |
| `/index.json` | `nanbei-luduo-data-v1` 索引，包含逻辑路径、类型、大小、SHA-256 等字段 |
| `/objects/<sha256>` | 当前索引引用的对象，支持 HEAD、ETag 与单段 Range |
| `/files/<path>` | 按当前逻辑文件名下载，如 `/files/tool/luduo.pyz` |
| `/bundle.zip` | 先运行 `bundle` 生成当前整包，索引更新后需重新生成 |

远程访问只使用部署方控制的 HTTPS 地址。请限制数据范围、请求量和访问来源，按需用反向代理终止 TLS。同一机器上的回环地址例外。不要把整个缓存静态挂出，里面可能还有旧版本、断点与临时文件。请保持地图管理 API 和数据读取入口分离。

在接收端设置 `INDEX_SHA` 为从可信渠道获得的 **索引 SHA-256**。示例使用本机服务。`check` 可在空缓存上运行。`bytes_to_fetch` 按缺失对象去重，`deployment` 同时显示活动版本状态。

```sh
url=http://127.0.0.1:5198
python -S tools/offline.py check --url "$url" --cache .runtime/receiver --target .runtime/live
python -S tools/offline.py download --url "$url" --cache .runtime/receiver --pin "$INDEX_SHA"
python -S tools/offline.py verify --cache .runtime/receiver --pin "$INDEX_SHA"
```

`download` 只传输缺失或损坏的对象，下载结束后复核索引。网络中断、摘要不符、索引在传输中变化时保留原快照。重试同一命令可复用已经校验的对象和适合续传的断点。原料、制图工具和成品快照均可通过该协议传输，分别使用自己的缓存路径与索引摘要。缺少可靠发布者身份时，同一地址返回的摘要不能代替独立核验。

仅需某项文件时，从索引读取实际 `path`，用 `file --check` 查看 `missing`、`current` 或 `different`，去掉 `--check` 后才写入。文件不同会保留原文件并报错，改用新目标名即可。普通 npm 工件示例为当前软件包名和版本。

```sh
python -S tools/offline.py file --url "$url" --pin "$INDEX_SHA" --path sdk/nanbei-luduo-map-sdk-0.1.0.tgz --out .runtime/sdk.tgz --check
python -S tools/offline.py file --url "$url" --pin "$INDEX_SHA" --path sdk/nanbei-luduo-map-sdk-0.1.0.tgz --out .runtime/sdk.tgz
```

## 2. 用离线介质替代网络传输

在准备机执行 `python -S tools/offline.py bundle --cache .runtime/kit`，保存输出的 `path`、`sha256` 和 `index_sha256`。把 ZIP 拷贝到断网机。`ZIP_SHA` 对应整份 ZIP，`INDEX_SHA` 对应内部索引，两者用途不同。不要执行未独立核验的可执行程序、脚本或容器镜像。

```sh
python -S tools/offline.py check-bundle --archive "$KIT_ZIP" --sha256 "$ZIP_SHA" --cache .runtime/receiver --target .runtime/live
python -S tools/offline.py import-bundle --archive "$KIT_ZIP" --sha256 "$ZIP_SHA" --cache .runtime/receiver
python -S tools/offline.py verify --cache .runtime/receiver --pin "$INDEX_SHA"
```

`check-bundle` 只检查介质、清单和缓存差异。`import-bundle` 在导入时还会逐一核对对象内容。制图原料也可用同一组命令导入，目标缓存例如 `.runtime/inputs`，导入后可直接用于 `build`。原料仓库、地图仓库和工具仓库不要共用一个 `index.json`。

## 3. 激活和回退

`deploy` 校验索引和对象，先在同一文件系统的新版本目录中安装，验证完成才替换 `deployment.json`。相同索引且当前目录完整时复用已安装目录。`active` 会验证目录内容并返回路径，旧版本仍保留在 `releases/`。同一目标只允许一个写入进程。

```sh
python -S tools/offline.py deploy --cache .runtime/receiver --target .runtime/live --pin "$INDEX_SHA"
active=$(python -S tools/offline.py active --target .runtime/live | python -c 'import json,sys; print(json.load(sys.stdin)["path"])')
node "$active/start.mjs"
```

默认启动只读 Demo 和读取服务，打开控制台给出的本机地址。只启动 API 可用 `node "$active/start.mjs" --api-only`，默认监听 `127.0.0.1:8081`。仅地图快照不含 `start.mjs`，为已有读取进程设置 `MAP_DATA_ROOT="$active/mapdata"`。仅原料快照部署后内容位于 `$active/raw`。不要把管理写入目录指向已校验的只读安装树，否则 `active` 会报告内容已改变。

更新时重新执行下载或导入、核验、`deploy` 和 `active`，然后用新的目录重启实例或让代理切到已就绪的新实例。切换指针不改变已运行进程打开的目录。浏览器调用 `await map.refreshCatalog()`，需要等待绘制结束时再调用 `await map.whenIdle()`。

回退前确认上一版本可用。`rollback` 校验并交换当前和上一份目录，随后仍要重启或切换运行实例。只修改单个区域时可通过[管理服务](03-api-contract.md)的区域安装与回滚接口操作独立的可写地图卷。

```sh
python -S tools/offline.py rollback --target .runtime/live
python -S tools/offline.py active --target .runtime/live
python -S tools/offline.py verify --cache .runtime/receiver --target .runtime/live
```

## 4. Windows x64 便携运行

在准备机获取固定版本的 Node 运行文件。`windows` 仅接受完整运行套件，原料和额外工具请分开传输。Windows 工具缓存只含 `node.zip`，固定下载地址和摘要见[运行环境清单](../tools/offline/windows-x64.toml)。`--out` 指定不存在的 ZIP，命令不会覆盖旧包。

```powershell
$env:PYTHONUTF8 = '1'
python -S tools/offline.py source-download --plan tools/offline/windows-x64.toml --cache .runtime/win-tools
python -S tools/offline.py windows --cache .runtime/kit --pin $env:INDEX_SHA --runtime .runtime/win-tools --out .runtime/luduo-win.zip
Get-FileHash -Algorithm SHA256 -LiteralPath .runtime/luduo-win.zip
```

接收端核对整份便携 ZIP 的摘要，完整解压到一个新目录。`luduo/start.cmd` 在本机端口启动 Demo，`luduo/api.cmd` 只启动读取 API。按控制台提示访问。启动入口使用同目录下的 Node，无需系统 Node、npm 或 Python。更新时另解压到新的目录，保留此前目录用于回退。便携 ZIP 含运行程序和使用方地图，只保留在授权环境。不要与 `bundle` 产生的通用交换 ZIP 混用。

## 5. Docker 离线部署

### 从准备机导出镜像

先按[制图环境](04-offline-data.md)构建四个同标签镜像。`publish_tools.py` 通过 Docker 的 `image inspect --platform linux/amd64` 和 `image save --platform linux/amd64` 导出 Linux amd64 版本。请使用支持上述选项的 Docker 版本。指定 `--tag` 时仅收取约定的四张镜像与 Compose 入口，指定 `--windows` 时另需便携 ZIP 的独立摘要。可以一次指定两者。每次生成的工具索引只包含此次明确指定的内容。

```sh
python -S tools/publish_tools.py --cache .runtime/tool-feed --tag local
python -S tools/offline.py verify --cache .runtime/tool-feed
python -S tools/offline.py serve --cache .runtime/tool-feed --port 5196
```

使用上述 `file` 流程和工具仓库自己的索引摘要，分别获取 `tool/luduo-linux-amd64.tar` 和 `tool/luduo-compose.zip`。如果准备机选择了 Windows 便携 ZIP，也能单独下载 `tool/luduo-windows-x64.zip`。工具仓库和含地图的套件属于不同介质。目标机先核对各自的 SHA-256，加载镜像并将 Compose ZIP 解压到一个干净目录。`images.env` 记录实际镜像名，索引中 `images` 的顺序为读取、管理、制图、离线。

```sh
docker image load --input luduo-linux-amd64.tar
docker image inspect --platform linux/amd64 --format '{{.Id}}' nanbei-luduo-read:local nanbei-luduo-manager:local nanbei-luduo-builder:local nanbei-luduo-offline:local
```

### 直接挂载通用 ZIP

以下命令在解压后的 Compose 目录执行，`KIT_ZIP` 为 `bundle` 生成的完整 `--kit` ZIP 的绝对路径。读取进程在内网中校验介质并解压到临时文件系统，校验失败会拒绝启动。设置 `MAP_WORK_SIZE` 时预留解压后所有对象、安装副本和临时空间，默认 1024m。重启会重新从介质安装。大范围数据优先使用预先部署的目录。

```sh
export MAP_BUNDLE_ZIP="$KIT_ZIP" MAP_BUNDLE_SHA256="$ZIP_SHA"
docker compose --env-file images.env -f compose.bundle.yml up -d --pull never --wait
curl -fsS http://127.0.0.1:8081/readyz
```

### 预先部署的目录

与直挂 ZIP 方式分开使用，避免占用同一个端口。只读模式的 `MAP_DATA_DIR` 可以指向 `active` 返回路径中的 `mapdata`。读取进程需要相应的读取权限。运行于源码目录时 Compose 文件位于 `tools/offline/`，使用默认的 `:local` 标签可省略 `--env-file images.env`。

```sh
export MAP_DATA_DIR="$active/mapdata"
docker compose --env-file images.env -f compose.yml up -d --pull never --wait
```

需要独立显示目录时，另设 `MAP_DISPLAY_ROOT` 为 `prepare_display.py` 输出的绝对路径并叠加 `-f compose.display.yml`。该目录作为整体只读挂载到 `/display`。更新时使用新的目录重新创建实例，避免运行中替换单个字体或目录文件。

### 可选管理和断网制图

准备独立的可写地图目录和管理令牌文件。令牌通过 Compose secret 挂载，管理服务从 `MAP_ADMIN_TOKEN_FILE` 读取。不要把令牌嵌入浏览器代码、镜像、URL 或仓库文件。默认读取和管理入口分别映射到本机 `8081` 和 `8082`，可以通过 `MAP_READ_PORT`、`MAP_WRITE_PORT` 调整。管理进程需要能以 UID 1000 写入地图卷，读取进程只读。数据库和作业记录在独立的 `state` 卷，保留该卷以便重启后恢复。

```sh
export MAP_DATA_DIR="$WRITABLE_MAPS" MAP_ADMIN_TOKEN_FILE="$PRIVATE_TOKEN_FILE"
docker compose --env-file images.env -f compose.yml --profile management up -d --pull never --wait
```

重建时使用配置了只读原料缓存的制图镜像。示例中 `INPUTS_DIR` 是含 `index.json` 和 `objects/` 的本地完整缓存，`DISPLAY_DIR` 是已核对的显示目录。此配置让制图环境和纯管理环境共用管理入口，不启动第二个写进程。准备缓存时应使用联网准备机，离线管理服务不负责拉取互联网数据。

```sh
export MAP_SOURCE_CACHE="$INPUTS_DIR" MAP_DISPLAY_ROOT="$DISPLAY_DIR"
docker compose --env-file images.env -f compose.yml -f compose.builder.yml -f compose.display.yml \
  --profile management up -d --pull never --wait
```

服务运行在内部网络，只有转发进程同时连接入口网络。代理固定转发到读取或管理服务，默认仅本机可访问。另行提供外部访问时由部署方配置 TLS、权限与流量控制。请避免直接发布开发服务器。

## 6. 验收与排障

- 查看 `/healthz` 和 `/readyz`，并检查 `/v1/catalog` 返回的活动版本、`vector_layers`、`terrain` 与署名。浏览器访问 `/v1/fonts/manifest.json`、`/v1/sprite/default-light.svg`，再按真实覆盖范围检索和移动视口。空目录或无覆盖区域会出现 `No Data`，读取错误另有状态。
- 对相同地图、不同运行环境的两次更新，核对 `bytes_to_fetch` 只包含变化对象。用错误的整包摘要对隔离测试目录执行 `check-bundle` 应失败且不会切换版本。用两份不同快照验证 `deploy → rollback → rollback`，每次核对 `active` 输出与服务的就绪状态。
- 更新工具输出中的 `missing`、`different`、`corrupt`、`blocked`、`update`、`untracked` 等状态需要调用方处理。进程返回 0 表示检查运行成功，仍需检查各条目。错误通常为 1，原料检查有不可达项为 2，中断为 130。
- 对不同系统生成的显示资源，先确认采用相同输入和锁文件，再逐项对照 `display-sources.json` 的 `output_files`，包括许可文本。跨系统传递文件应保留字节，不自行转换换行符。
- 连续运行 `npm run test:offline`、`npm run test:browser` 可用生成样例验证标准工作流。容器测试与实数据验证的前提见[运行与验收](02-runtime-and-release.md)。
