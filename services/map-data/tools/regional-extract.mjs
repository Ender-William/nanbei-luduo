/** 从共享地图快照提取一个区域，保留 MVT/DEM 原始字节，重建区域检索库。 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import { safeJoin } from '../package-catalog.mjs'
import { withinBbox } from '../search-order.mjs'
import { validateRegion } from '../store.mjs'
import { writeSearchDatabase } from './search-index-db.mjs'

function subset(value, source) {
  const bbox = String(value).split(',').map(v => v.trim() ? Number(v) : NaN)
  const [w, s, e, n] = bbox
  if (bbox.length !== 4 || !bbox.every(Number.isFinite) || w >= e || s >= n
    || !Array.isArray(source) || source.length !== 4 || !source.every(Number.isFinite)
    || w < source[0] || s < source[1] || e > source[2] || n > source[3]) {
    throw new Error('裁剪范围须完整位于来源地图包内')
  }
  return bbox
}

export function regionMetadata(manifest, options) {
  if (options.bounds === undefined && options.code === undefined && options.name === undefined) return manifest
  const bbox = subset(options.bounds, manifest.bbox)
  const region = options.code ?? manifest.region_code
  validateRegion(region)
  const name = (options.name ?? (region === manifest.region_code ? manifest.region_name : region)).trim()
  if (!name) throw new Error('区域名称不能为空')
  const terrain = { ...manifest.terrain }
  const prefix = '/v1/packages/' + encodeURIComponent(region)
  if (terrain.enabled) {
    const extension = terrain.format === 'float32' ? 'dem' : 'png'
    terrain.tile_path = prefix + '/terrain/{z}/{x}/{y}.' + extension
  }
  const tile_path = prefix + '/tiles/' + encodeURIComponent(manifest.style_profile) + '/{z}/{x}/{y}.mvt'
  return { ...manifest, bbox, terrain, tile_path, region_name: name, region_code: region,
    source_region: manifest.region_code, parent_code: region === manifest.region_code ? manifest.parent_code : null }
}

/** 不继承仅在源包其他区域出现的主题。底图无需额外的 MVT 解码。 */
export function recordLayers(minimum, available, data, zoom) {
  if (available.every(id => id === 'base' || minimum.has(id))) return
  const { layers } = new VectorTile(new PbfReader(data))
  for (const id of available) {
    if (id !== 'base' && !minimum.has(id) && layers[id]?.length) minimum.set(id, zoom)
  }
}

function *withinRows(db, bounds) {
  const [west, south, east, north] = bounds
  const rows = db.prepare('SELECT rowid, * FROM places WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? ORDER BY rowid')
  for (const place of rows.iterate(west, east, south, north)) {
    const aliases = JSON.parse(place.aliases || '[]')
    yield { ...place, id: place.id || 'address-' + place.rowid, aliases,
      address: place.address || (place.layer === 'address' ? place.name : '') }
  }
}

function subsetSqlite(source, output, manifest) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r => [r.key, r.value]))
    if (meta.region_code !== manifest.source_region || meta.package_version !== manifest.source_version) {
      throw new Error('源地图包和检索版本不一致')
    }
    const stats = writeSearchDatabase(join(output, 'search.sqlite'), {
      regionCode: manifest.region_code, packageVersion: manifest.package_version,
      indexVersion: manifest.search_index_version, places: withinRows(db, manifest.bbox),
    })
    manifest.search_bytes = stats.bytes
    manifest.search_entries = stats.entries
  } finally {
    db.close()
  }
}

export function extractSearch(input, output, manifest) {
  const sql = safeJoin(input, 'search.sqlite'), json = safeJoin(input, 'search.json')
  const hasDb = existsSync(sql)
  if ((!hasDb && (!existsSync(json) || manifest.search_format === 'sqlite-fts5'))
    || (!existsSync(json) && manifest.search_format === 'json')) throw new Error('缺少来源检索文件')
  if (hasDb) subsetSqlite(sql, output, manifest)
  if (!existsSync(json)) return
  const body = JSON.parse(readFileSync(json, 'utf8'))
  if (!Array.isArray(body.places) || (body.region_code && body.region_code !== manifest.source_region)
    || (body.package_version && body.package_version !== manifest.source_version)) {
    throw new Error('源地图包与 JSON 索引不匹配')
  }
  const places = body.places.filter(p => withinBbox(p, manifest.bbox))
  const path = join(output, 'search.json')
  writeFileSync(path, JSON.stringify({ ...body, places, region_code: manifest.region_code,
    package_version: manifest.package_version, index_version: manifest.search_index_version }), { flag: 'wx' })
  if (!hasDb) manifest.search_entries = places.length
  manifest.search_json_bytes = statSync(path).size
}
