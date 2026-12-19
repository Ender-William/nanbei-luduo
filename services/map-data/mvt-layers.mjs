/** 按需读取 MVT 的完整图层段。仅检查图层名，无需重编码要素或几何。 */
import { PbfReader } from 'pbf'

import { buildEmptyTile } from './fixture.mjs'
import { MapDataStoreError } from './package-catalog.mjs'

const OPTIONAL = new Set(['hiking_routes', 'cycling_routes', 'transit', 'subway'])
const TILE_LAYER_TAG = (3 << 3) | 2
const LAYER_NAME_TAG = (1 << 3) | 2
const EMPTY = buildEmptyTile()

function layerName(bytes) {
  const pbf = new PbfReader(bytes)
  while (pbf.pos < pbf.length) {
    const tag = pbf.readVarint()
    if (tag === LAYER_NAME_TAG) return pbf.readString()
    pbf.skip(tag)
  }
  throw new Error('MVT 缺少图层名')
}

function filter(data, layers) {
  const pbf = new PbfReader(data)
  const members = []
  while (pbf.pos < pbf.length) {
    const start = pbf.pos
    const tag = pbf.readVarint()
    if (tag === TILE_LAYER_TAG) {
      const name = layerName(pbf.readBytes())
      if (!layers.has(OPTIONAL.has(name) ? name : 'base')) continue
    } else {
      pbf.skip(tag)
    }
    if (pbf.pos > pbf.length) throw new Error('MVT 数据不完整')
    members.push(data.subarray(start, pbf.pos))
  }
  if (!members.length) return EMPTY
  return members.length === 1 ? members[0] : Buffer.concat(members)
}

/** 未指定 layers 的旧调用继续获取原始 MVT。 */
export function selectMvtLayers(tile, params) {
  const values = params.getAll('layers')
  if (!values.length) return tile
  const layers = new Set(values[0].split(','))
  if (values.length > 1 || [...layers].some(id => id !== 'base' && !OPTIONAL.has(id))) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '瓦片图层参数不合法')
  }
  return { ...tile, data: filter(tile.data, layers) }
}
