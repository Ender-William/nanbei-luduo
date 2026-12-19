/** 依据区域清单裁剪共享的数值高程瓦片目录。 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { validateTile } from '../store.mjs'

const MAX_GRID_SIDE = 1025
const FLOAT_BYTES = 4

export function overlaps([west, south, east, north], z, x, y) {
  const n = 2 ** z
  const row = lat => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n
  return x < (east + 180) / 360 * n && x + 1 > (west + 180) / 360 * n
    && y < row(south) && y + 1 > row(north)
}

function readHeights(path) {
  const size = statSync(path).size
  const side = Math.sqrt(size / FLOAT_BYTES)
  if (!Number.isInteger(side) || side < 2 || side > MAX_GRID_SIDE) {
    throw new Error('高程网格尺寸不合法')
  }
  const bytes = readFileSync(path)
  for (let offset = 0; offset < size; offset += FLOAT_BYTES) {
    if (!Number.isFinite(bytes.readFloatLE(offset))) throw new Error('高程样本含有无效值')
  }
  return bytes
}

/** 只向派生包写入匹配网格，并保留底图署名。 */
export function attachDem(paths, output, manifest, options) {
  let min = Infinity, max = -Infinity, count = 0, bytes = 0
  for (const path of paths) {
    const match = /^(\d+)[\\/](\d+)[\\/](\d+)\.dem$/.exec(path)
    if (!match) throw new Error('高程瓦片路径无效')
    const [z, x, y] = match.slice(1).map(Number)
    validateTile(z, x, y)
    if (!overlaps(manifest.bbox, z, x, y)) continue
    const data = readHeights(join(options.terrainDir, path))
    const target = join(output, 'terrain', path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data, { flag: 'wx' })
    min = Math.min(min, z)
    max = Math.max(max, z)
    bytes += data.length
    count += 1
  }
  if (!count) throw new Error('高程与区域包没有相交的瓦片')
  manifest.terrain_count = count
  manifest.terrain_bytes = bytes
  manifest.terrain = {
    enabled: true, format: 'float32', min_zoom: min, max_zoom: max,
    tile_path: '/v1/packages/' + manifest.region_code + '/terrain/{z}/{x}/{y}.dem',
  }
  manifest.attribution = [manifest.attribution, options.terrainAttribution].filter(Boolean).join(' · ')
}
