# 南北路多

南北路多是独立的 OSM 矢量地图组件。浏览器 SDK 负责 WebGL2 渲染与业务图层；读取服务提供区域目录、瓦片、字体与地点检索；管理服务负责地图包安装、更新和回滚。

## 启动演示

需要 Node 24.12 或更高版本。先在仓库根目录安装依赖和构建 SDK。

```sh
npm ci --prefix packages/map-sdk
npm run build --prefix packages/map-sdk
npm ci --prefix services/map-data
npm ci --install-links --prefix apps/demo
```

在两个终端分别运行以下命令，打开 http://127.0.0.1:5199 。拖动或缩放即可浏览已安装的数据，跨包边界时自动加载，没有覆盖的部分平铺 `No Data`。默认示例可以检索“北京”，切换主题并查看示例图层。

```sh
npm start --prefix services/map-data
```

```sh
npm start --prefix apps/demo
```

## 分发 SDK

```sh
npm run test:package --prefix packages/map-sdk
cd packages/map-sdk
npm pack
```

在其他项目运行 `npm install --offline /path/to/nanbei-luduo-map-sdk-0.1.0.tgz`，然后从 `nanbei-luduo-map-sdk` 导入 `MapDataClient` 和 `VectorMap`。SDK 主入口为 ESM，包含公开类型和两个可以独立加载的 Worker。CI 在空 npm 缓存下安装 tarball，并编译独立消费者的 TypeScript 代码。

- [SDK 接入示例](packages/map-sdk/README.md)
- [地图服务、更新与验收](docs/02-runtime-and-release.md)
- [拆分计划与边界](docs/01-osm-vector-extraction-plan.md)

渲染与数据服务起源于 Pseudos 的 OSM 矢量实现（来源提交 `acfd21b`）。代码许可见 LICENSE；字体声明保存在 services/map-data/assets。应用应显示实际区域包的署名。
