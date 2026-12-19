# 南北路多

南北路多是一套可嵌入其他项目的离线 OSM 矢量地图组件。浏览器通过 SDK 连接只读 API。地图安装、制图和更新可以由宿主项目单独部署，Demo 只演示公开接口的接入。

[快速开始](#运行无需真实地图的-demo) · [更多截图](#更多截图) · [接入本机数据](#接入本机数据) · [SDK 文档](packages/map-sdk/README.md)

[![南北路多桌面 Demo，户外模式下从摩纳哥港到法国博索莱伊的街道与徒步路线，面板显示视野覆盖两个区域](docs/screenshots/monaco-beausoleil.png)](docs/screenshots/monaco-beausoleil.png)

摩纳哥港与法国博索莱伊（Beausoleil）同屏显示。拖动时，SDK 自动加载相邻地图包。绿色线条标出徒步路线。

**项目不提供数据包。** 仓库和 npm 工件都不分发地图。使用方可以自行选择有授权的公开原料，匿名检查和下载到本地，在断网环境制图、安装、核验和回退。生成数据、离线介质和本地状态均不进 Git。

| 需要的能力 | 入口 |
| --- | --- |
| WebGL2 渲染、相机、业务覆盖层和主题图层 | [浏览器 SDK](packages/map-sdk/README.md) |
| 按视口读图、查地址和地点、拾取要素、读取高程 | [只读服务](services/map-data/README.md) |
| 受鉴权的安装、更新、重建、回滚和任务管理 | [管理服务](services/map-manager/README.md) |
| 区域提取、原料同步、字体、路线与高程制作 | [原料与制图](docs/04-offline-data.md) |
| Windows 便携运行、Docker、离线介质和增量更新 | [部署与回退](docs/05-deployment.md) |
| 最小宿主、搜索和图层交互 | [Demo](apps/demo/README.md) |

## 运行无需真实地图的 Demo

需要 Node 24.12+、npm 和支持 WebGL2 的浏览器。在仓库根目录执行以下命令。

```sh
npm ci --prefix packages/map-sdk
npm ci --prefix services/map-data
npm run dev -- --fixture
```

打开[本机 Demo](http://127.0.0.1:5199/) 即可测试地图交互和地点检索。`--fixture` 使用代码生成的开发样例并关闭管理入口。要复现截图中的路线和地形，请按[双区域制图示例](docs/04-offline-data.md)准备本机数据。设置 `PORT` 可修改端口。

## 接入本机数据

运行 `npm run dev` 会重新构建并离线安装当前 SDK。预览优先连接 `MAP_DATA_URL`，否则使用 `MAP_DATA_ROOT`、已有的 `.runtime/mapdata` 或开发样例。显式指定的空目录保持空覆盖。`MAP_DISPLAY_ROOT` 可指向离线生成的地区名称和字体目录。管理服务默认关闭。

地图按位置自动加载，一个视口可以同时包含多份地图，未覆盖处重复显示 `No Data`。SDK 使用包中声明的能力启用主题资源，支持户外、驾车、徒步、骑行、公共交通和带高程的倾斜视图。线路的实际类型和覆盖范围由制图原料决定。[双区域演练](docs/04-offline-data.md)说明如何自行生成摩纳哥与法国沿海的同源数据。

## 更多截图

在摩纳哥搜索海洋博物馆，选中结果后，地图会定位并高亮该地点。向西拖到法国格拉斯附近，超出本地数据覆盖范围的部分会平铺 `No Data`。点击截图可查看原图。

| 摩纳哥 · 离线检索 | 格拉斯 · 覆盖边缘 |
| :---: | :---: |
| [![选中摩纳哥海洋博物馆后，地图定位到蓝色标记，结果卡片显示距离和地点类型](docs/screenshots/monaco-search.png)](docs/screenshots/monaco-search.png) | [![格拉斯西侧的空白区域平铺 No Data，右侧仍显示已覆盖的街道和地点](docs/screenshots/grasse-coverage.png)](docs/screenshots/grasse-coverage.png) |

### 手机视图

| 埃兹<br>山地徒步 | 尼斯<br>公共交通 | 昂蒂布<br>沿海骑行 |
| :---: | :---: | :---: |
| [![埃兹山村与海岸之间的徒步路线，开启 3D 地形后可见山坡起伏](docs/screenshots/eze-terrain.png)](docs/screenshots/eze-terrain.png) | [![尼斯市区夜间配色，红蓝公共交通线路横穿街区](docs/screenshots/nice-transit.png)](docs/screenshots/nice-transit.png) | [![昂蒂布港口与老城，蓝色骑行路线沿海岸延伸](docs/screenshots/antibes-cycling.png)](docs/screenshots/antibes-cycling.png) |

截图来自本地 [Demo](apps/demo/README.md)，仅展示摩纳哥和法国蔚蓝海岸。地图数据 © [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)，矢量瓦片 © [OpenMapTiles](https://openmaptiles.org/)。高程来自 [Mapzen Terrain Tiles](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)，完整署名见[原料与制图](docs/04-offline-data.md)。

## 作为依赖使用

```sh
npm run test:package
cd packages/map-sdk
npm pack
```

在宿主项目中执行 `npm install --offline /path/to/nanbei-luduo-map-sdk-0.1.0.tgz`，从 `nanbei-luduo-map-sdk` 导入 `MapDataClient` 和 `VectorMap`。入口为 ESM，包含 TypeScript 声明和两个 Worker。请将 Worker 与入口一起部署，保留相对路径。开发、验收及打包要求见[运行与发布](docs/02-runtime-and-release.md)。

## 验证和贡献

```sh
npm run test:contracts
npm run test:builder
npm run test:update
npm run test:offline
npm run test:browser
npm run test:repository
npm run audit:repository
```

Python 相关测试需要 uv 与 Python 3.12。浏览器测试需先执行 `uv run --with playwright python -m playwright install chromium`，或将 `CHROME_PATH` 指向本机浏览器。提交前可通过 `npm run guard:install` 安装当前仓库专用的本地钩子，`npm run guard:index` 检查暂存快照，`npm run guard:history` 复核当前分支可达的提交历史。

更多信息见[文档索引](docs/00-index.md)、[API 契约](docs/03-api-contract.md)、[贡献指南](CONTRIBUTING.md)和[安全说明](SECURITY.md)。项目源自 Pseudos 的 OSM 矢量实现（来源提交 `acfd21b`），代码许可见 [LICENSE](LICENSE)。字体及其他资源按各自许可使用，宿主应展示实际地图数据的署名。
