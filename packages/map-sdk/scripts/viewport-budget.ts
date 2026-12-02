/**
 * 4K 首视口 gzip 预算探针。
 *
 * 使用 SDK 的真实瓦片计划，对已安装区域包逐瓦片请求并累加压缩后
 * Content-Length；不读取全局包体积，也不使用单瓦片样本推算。
 */

import { planTiles } from '../src/core/tile-plan.ts'
import type { ViewState } from '../src/core/camera.ts'

const BUDGET_BYTES = 1024 * 1024
const REGION = process.env.MAP_DATA_REGION ?? 'MC'
const BASE_URL = (process.env.MAP_DATA_URL ?? 'http://127.0.0.1:8081')
  .replace(/\/+$/, '')
const STYLE = process.env.MAP_DATA_STYLE ?? 'default-light'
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
const plan = planTiles(view, { width: WIDTH, height: HEIGHT }, {
  maxTiles: MAX_TILES,
})
let gzipBytes = 0
let identityBytes = 0
let encodedTiles = 0
let emptyTiles = 0

for (const tile of plan.tiles) {
  const url = `${BASE_URL}/v1/packages/${encodeURIComponent(REGION)}`
    + `/tiles/${encodeURIComponent(STYLE)}/${tile.z}/${tile.x}/${tile.y}.mvt`
  const response = await fetch(url, {
    headers: { 'Accept-Encoding': 'gzip' },
  })
  if (!response.ok) {
    throw new Error(`tile ${tile.z}/${tile.x}/${tile.y}: ${response.status}`)
  }
  const headerBytes = Number(response.headers.get('content-length') ?? '')
  const body = headerBytes > 0 ? null : await response.arrayBuffer()
  const bytes = headerBytes > 0 ? headerBytes : body?.byteLength ?? 0
  if (response.headers.get('content-encoding') === 'gzip') {
    encodedTiles += 1
    gzipBytes += bytes
  } else {
    identityBytes += bytes
  }
  if (bytes === 0) emptyTiles += 1
}

const result = {
  region: REGION,
  style: STYLE,
  viewport: `${WIDTH}x${HEIGHT}`,
  zoom: ZOOM,
  center: view.center,
  plannedTiles: plan.tiles.length,
  gzipTiles: encodedTiles,
  emptyTiles,
  gzipBytes,
  identityBytes,
  budgetBytes: BUDGET_BYTES,
  pass: gzipBytes <= BUDGET_BYTES,
}
console.log(JSON.stringify(result))
if (!result.pass) process.exitCode = 1
