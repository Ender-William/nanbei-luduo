/**
 * 4K 首视口 gzip 预算探针。
 *
 * 使用 SDK 的真实瓦片计划，对已安装区域包逐瓦片请求并累加压缩后
 * Content-Length；不读取全局包体积，也不使用单瓦片样本推算。
 */

import { planVectorTileCoverage, tileSource } from '../src/core/tile-coverage.ts'
import { planTileResources, resourceUrl } from '../src/core/tile-resources.ts'
import { normalizeMapLayerVisibility, type MapLayerId } from '../src/style/layer-mode.ts'
import { MapDataClient } from '../src/service/client.ts'
import type { ViewState } from '../src/core/camera.ts'

const BUDGET_BYTES = Number(process.env.MAP_VIEWPORT_BUDGET_BYTES ?? 1024 * 1024)
const BASE_URL = (process.env.MAP_DATA_URL ?? 'http://127.0.0.1:8081')
  .replace(/\/+$/, '')
const WIDTH = Number(process.env.MAP_VIEWPORT_WIDTH ?? 3840)
const HEIGHT = Number(process.env.MAP_VIEWPORT_HEIGHT ?? 2160)
const ZOOM = Number(process.env.MAP_VIEWPORT_ZOOM ?? 12)
const CENTER = (process.env.MAP_VIEWPORT_CENTER ?? '7.42,43.73')
  .split(',')
  .map(Number)
const MAX_TILES = Number(process.env.MAP_VIEWPORT_MAX_TILES ?? 128)

if (CENTER.length !== 2 || CENTER.some((value) => !Number.isFinite(value))) {
  throw new Error('MAP_VIEWPORT_CENTER 必须是 lon,lat')
}
if (![WIDTH, HEIGHT, ZOOM, MAX_TILES].every(Number.isFinite)) {
  throw new Error('视口宽高、zoom 与 maxTiles 必须是数字')
}

const view: ViewState = {
  center: [CENTER[0], CENTER[1]],
  zoom: ZOOM,
  bearing: 0,
  pitch: 0,
}
if (![WIDTH, HEIGHT, MAX_TILES, BUDGET_BYTES].every(n => Number.isSafeInteger(n) && n > 0)
  || Math.abs(CENTER[0]) > 180 || Math.abs(CENTER[1]) > 85.05112878 || ZOOM < 0 || ZOOM > 22) {
  throw new Error('视口范围、层级或字节预算不合法')
}
const client = new MapDataClient(BASE_URL + '/v1')
const packages = await client.catalog()
const plan = planVectorTileCoverage(view, { width: WIDTH, height: HEIGHT },
  packages.map(tileSource), MAX_TILES)
let gzipBytes = 0
let identityBytes = 0
let encodedTiles = 0
let emptyTiles = 0

const enabled = normalizeMapLayerVisibility()
for (const name of (process.env.MAP_VIEWPORT_LAYERS ?? '').split(',').filter(Boolean)) {
  if (!Object.hasOwn(enabled, name)) throw new Error('不支持的图层 ' + name)
  enabled[name as MapLayerId] = true
}
const resources = planTileResources(plan, enabled)
for (const resource of resources) {
  const { tile } = resource.owner
  const url = resourceUrl(client.baseUrl, resource)
  const response = await fetch(url, {
    headers: { 'Accept-Encoding': 'gzip' },
  })
  if (!response.ok) {
    throw new Error(`tile ${tile.z}/${tile.x}/${tile.y}: ${response.status}`)
  }
  const body = await response.arrayBuffer()
  const length = response.headers.get('content-length')
  if (length == null && response.headers.has('content-encoding')) {
    throw new Error('压缩瓦片缺少 Content-Length，无法核验实际传输量')
  }
  const bytes = Number(length ?? body.byteLength)
  if (response.headers.get('content-encoding') === 'gzip') {
    encodedTiles += 1
    gzipBytes += bytes
  } else {
    identityBytes += bytes
  }
  if (body.byteLength === 0) emptyTiles += 1
}

const transferBytes = gzipBytes + identityBytes
const result = {
  regions: [...new Set(plan.map(row => row.source.region))].sort(),
  styles: [...new Set(plan.map(row => row.source.style))].sort(),
  viewport: `${WIDTH}x${HEIGHT}`,
  zoom: ZOOM,
  center: view.center,
  plannedTiles: plan.length,
  requests: resources.length,
  transferBytes,
  gzipTiles: encodedTiles,
  emptyTiles,
  gzipBytes,
  identityBytes,
  budgetBytes: BUDGET_BYTES,
  pass: plan.length > 0 && transferBytes <= BUDGET_BYTES,
}
console.log(JSON.stringify(result))
if (!result.pass) process.exitCode = 1
