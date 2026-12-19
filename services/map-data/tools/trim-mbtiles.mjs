/**
 * 按 Pseudos 渲染/检索字段裁剪 MBTiles 中的 MVT 属性。
 *
 * 输入和输出是构建期产物；工具不改变几何、图层名或 MVT 版本。
 */

import { copyFileSync, statSync } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

const nameKeys = new Set([
  'name',
  'name:zh',
  'name:zh-Hans',
  'name:zh-Hant',
  'name:en',
  'name:latin',
  'name_int',
  'name:fr',
  'name:it',
  'name:de',
  'name:es',
  'name:ru',
  'name:ja',
  'name:ko',
])
const detailKeys = new Set([
  'class',
  'subclass',
  'kind',
  'rank',
  'capital',
  'ref',
  'address',
  'housenumber',
  'street',
  'postcode',
  'city',
  'state',
  'country',
  'ele',
  'layer',
  'level',
  'admin_level',
  'disputed',
  'maritime',
  'id',
  'brand',
  'surface',
  'oneway',
  'route',
  'network',
  'sac_scale',
  'bicycle',
  'foot',
  'access',
  'colour',
  'operator',
  'station',
  'transit',
  'railway',
  'iata',
  'icao',
])

export const KEPT_PROPERTY_KEYS = new Set([
  ...nameKeys,
  ...detailKeys,
])

/** 仅保留当前客户端会读取的属性；未知字段在构建期移除。 */
export function trimProperties(properties) {
  return Object.fromEntries(
    Object.entries(properties).filter(([key]) => KEPT_PROPERTY_KEYS.has(key)),
  )
}

/** 将解码后的 vector-tile-js tile 包装为可重新序列化的裁剪 tile。 */
export function trimTile(tile) {
  const layers = {}
  let removed = 0
  for (const [name, layer] of Object.entries(tile.layers)) {
    const features = []
    for (let index = 0; index < layer.length; index += 1) {
      const feature = layer.feature(index)
      const properties = trimProperties(feature.properties)
      removed += Object.keys(feature.properties).length
        - Object.keys(properties).length
      features.push({
        id: feature.id,
        type: feature.type,
        properties,
        loadGeometry: () => feature.loadGeometry(),
      })
    }
    layers[name] = {
      name,
      version: layer.version ?? 2,
      extent: layer.extent,
      length: features.length,
      feature: (index) => features[index],
    }
  }
  return {
    tile: { layers },
    removed,
  }
}

export function trimTileBytes(raw) {
  const compressed = raw.length >= 2
    && raw[0] === 0x1f
    && raw[1] === 0x8b
  const data = compressed ? gunzipSync(raw) : raw
  const decoded = new VectorTile(new PbfReader(data))
  const { tile, removed } = trimTile(decoded)
  const encoded = Buffer.from(vtpbf(tile))
  const output = compressed ? gzipSync(encoded) : encoded
  return {
    data: output,
    removed,
    before: raw.length,
    after: output.length,
  }
}

export function trimMbtiles(input, output) {
  if (input === output) {
    throw new Error('输入和输出 MBTiles 不能相同')
  }
  copyFileSync(input, output)
  const db = new DatabaseSync(output)
  const tilesKind = db.prepare(
    "SELECT type FROM sqlite_master WHERE name = 'tiles'",
  ).get()?.type
  const store = tilesKind === 'view' ? findImageStore(db) : {
    table: 'tiles',
    key: null,
  }
  const table = quoteIdentifier(store.table)
  const key = store.key ? quoteIdentifier(store.key) : 'rowid'
  const rows = db.prepare(
    `SELECT ${key} AS key, tile_data FROM ${table}`,
  ).all()
  const update = db.prepare(
    `UPDATE ${table} SET tile_data = ? WHERE ${key} = ?`,
  )
  const countTiles = db.prepare('SELECT COUNT(*) AS count FROM tiles')
  let before = 0
  let after = 0
  let removed = 0
  for (const row of rows) {
    const result = trimTileBytes(row.tile_data)
    if (result.removed > 0) {
      update.run(result.data, row.key)
    }
    before += result.before
    after += result.removed > 0 ? result.after : result.before
    removed += result.removed
  }
  const tiles = countTiles.get().count
  db.exec('VACUUM')
  db.close()
  return {
    tiles,
    storedImages: rows.length,
    beforeBytes: before,
    afterBytes: after,
    removed,
    fileBytes: statSync(output).size,
  }
}

function findImageStore(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all()
  for (const { name } of tables) {
    const columns = db.prepare(
      `PRAGMA table_info(${quoteIdentifier(name)})`,
    ).all()
    const dataColumn = columns.find((column) => column.name === 'tile_data')
    if (!dataColumn) continue
    const primaryKey = columns.find((column) => column.pk > 0)
    return { table: name, key: primaryKey?.name ?? null }
  }
  throw new Error('无法定位 MBTiles 瓦片数据表')
}

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`
}

if (process.argv[1]?.endsWith('trim-mbtiles.mjs')) {
  const input = process.argv[2]
  const output = process.argv[3]
  if (!input || !output) {
    console.error('usage: node tools/trim-mbtiles.mjs <input.mbtiles> <output.mbtiles>')
    process.exit(1)
  }
  console.log(JSON.stringify(trimMbtiles(input, output)))
}
