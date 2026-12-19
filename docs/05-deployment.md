---
covers:
  - services/map-manager/luduo_sync
  - tools/offline.py
  - tools/offline
  - tests/windows_smoke.ps1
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
