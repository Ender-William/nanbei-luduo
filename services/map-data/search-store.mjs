/** 区域检索索引按需打开，每次查询固定为读取清单时的版本。 */
import { existsSync, readFileSync } from 'node:fs'

import { comparePackageCoverage } from './feature-at.mjs'
import { MapDataStoreError, safeJoin } from './package-catalog.mjs'
import { openSearchDatabase, SEARCH_DB_FILENAME, SEARCH_FORMAT } from './search-db.mjs'
import { MAX_RESULTS, normalizeLimit, normalizeText, sortRows, withDistance, withinBbox } from './search-order.mjs'

const MAX_OPEN_INDEXES = 8

function badIndex() {
  return new MapDataStoreError(500, 'MAP_DATA_SEARCH_500', '本地检索索引不可用')
}

function invalidCenter() {
  return new MapDataStoreError(400, 'MAP_DATA_400', '检索中心点不合法')
}

function loadDatabase(manifest, file) {
  const index = openSearchDatabase(file)
  const meta = index.meta
  if ((meta.region_code && meta.region_code !== manifest.region_code)
    || (meta.package_version && meta.package_version !== manifest.package_version)
    || (manifest.search_index_version && meta.index_version !== manifest.search_index_version)) {
    index.close()
    throw badIndex()
  }
  return index
}

function loadLegacyIndex(manifest, file) {
  if (!existsSync(file)) throw new MapDataStoreError(404, 'MAP_DATA_SEARCH_404', '检索索引不存在')
  const index = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(index?.places) || (manifest.search_index_version && index.index_version
    && manifest.search_index_version !== index.index_version)) throw badIndex()
  index.places = index.places.filter(place => typeof place?.name === 'string'
    && Number.isFinite(place.lon) && Number.isFinite(place.lat)
    && Math.abs(place.lon) <= 180 && Math.abs(place.lat) <= 90)
  return index
}

/** 每个包只留一个版本，JSON 也应用相同的 LRU 上限。 */
export class SearchStore {
  constructor(catalog) {
    this.catalog = catalog
    this.indexes = new Map()
    this.opens = 0
  }

  drop(region) {
    this.indexes.get(region)?.index.close?.()
    this.indexes.delete(region)
  }

  close() {
    for (const region of this.indexes.keys()) this.drop(region)
  }

  source(manifest) {
    const region = manifest.region_code
    const directory = this.catalog.manifestDirectories.get(manifest)
    const key = JSON.stringify([directory, manifest.package_version,
      manifest.search_index_version, manifest.search_format])
    const cached = this.indexes.get(region)
    if (cached?.key === key) {
      this.indexes.delete(region)
      this.indexes.set(region, cached)
      return cached
    }
    this.drop(region)
    const file = safeJoin(directory, SEARCH_DB_FILENAME)
    const sqlite = manifest.search_format === SEARCH_FORMAT
      || (!manifest.search_format && existsSync(file))
    const index = sqlite ? loadDatabase(manifest, file)
      : loadLegacyIndex(manifest, safeJoin(directory, 'search.json'))
    if (sqlite) this.opens += 1
    const source = { key, sqlite, index }
    this.indexes.set(region, source)
    if (this.indexes.size > MAX_OPEN_INDEXES) this.drop(this.indexes.keys().next().value)
    return source
  }

  query(manifest, query, category, limit, options) {
    try {
      const { index, sqlite } = this.source(manifest)
      const bbox = coverageIntersection(manifest.bbox, options.bbox)
      if (sqlite) return index.search({ query, category, limit, ...options, bbox, useRtree: !!options.bbox })
      return searchJsonIndex(index, manifest, query, category, limit, { ...options, bbox })
    } catch (error) {
      this.drop(manifest.region_code)
      if (error instanceof MapDataStoreError) throw error
      if (error.code === 'MAP_DATA_SEARCH_404') {
        throw new MapDataStoreError(404, error.code, '检索索引不存在')
      }
      throw badIndex()
    }
  }

  search(region, query, category, limit, searchOptions) {
    const manifest = this.catalog.readManifest(region)
    const options = normalizeSearchOptions(searchOptions)
    const data = this.query(manifest, query, category, limit, options)
    return { provider: 'local', scope: region, index_version: data.index_version,
      results: data.results.map(publicResult) }
  }

  searchAll(query, category, limit, searchOptions) {
    const options = normalizeSearchOptions(searchOptions)
    const packages = this.catalog.readCatalog().sort(comparePackageCoverage)
    const unique = new Map()
    let valid = 0
    let broken = false
    for (const manifest of packages) {
      if (options.bbox && !overlaps(manifest.bbox, options.bbox)) continue
      try {
        const data = this.query(manifest, query, category, MAX_RESULTS, options)
        valid += 1
        mergePlaces(unique, data.results, manifest)
      } catch (error) {
        if (!(error instanceof MapDataStoreError)) throw error
        if (error.status !== 404 || manifest.search_format || manifest.search_index_version) broken = true
      }
    }
    if (!valid && broken) {
      throw new MapDataStoreError(503, 'MAP_DATA_SEARCH_503', '检索索引暂时不可用')
    }
    const rows = sortRows([...unique.values()], normalizeText(query), options.sort, options.center)
    return { provider: 'local', scope: 'all', index_version: 'global',
      results: rows.slice(0, normalizeLimit(limit)) }
  }
}

function coverageIntersection(bounds, requested) {
  if (!requested) return bounds
  return bounds.map((value, i) => i < 2 ? Math.max(value, requested[i]) : Math.min(value, requested[i]))
}

function overlaps([west, south, east, north], other) {
  return west <= other[2] && east >= other[0] && south <= other[3] && north >= other[1]
}

function mergePlaces(rows, places, manifest) {
  for (const place of places) {
    const key = JSON.stringify([normalizeText(place.name), place.category,
      Number(place.lon).toFixed(4), Number(place.lat).toFixed(4)])
    if (rows.has(key)) continue
    rows.set(key, { ...publicResult(place), region_code: manifest.region_code,
      region_name: manifest.region_name })
  }
}

/** 旧包没有数据库索引，先完整筛选排序，再截取返回结果。 */
function searchJsonIndex(index, manifest, query, category, limit, options) {
  const text = normalizeText(query)
  const wanted = String(category || '').trim()
  const matches = index.places
    .filter(place => !wanted || place.category === wanted)
    .filter(place => !text || normalizeText(searchableText(place)).includes(text))
    .filter(place => !options.bbox || withinBbox(place, options.bbox))
  const rows = sortRows(matches, text, options.sort, options.center).slice(0, normalizeLimit(limit))
  return {
    index_version: index.index_version || manifest.search_index_version || 'unknown',
    results: options.center ? rows.map(place => withDistance(place, options.center)) : rows,
  }
}

export function searchFixture(manifest, places, query, category, limit, searchOptions) {
  const options = normalizeSearchOptions(searchOptions)
  const result = searchJsonIndex({ places }, manifest, query, category, limit, options)
  return { provider: 'local', scope: manifest.region_code, ...result }
}

function publicResult(place) {
  if (!place || typeof place !== 'object') return place
  const { _rowid: _internalRowId, ...visible } = place
  return visible
}

function searchableText(place) {
  return [
    place.name,
    place.address,
    place.category,
    ...(Array.isArray(place.aliases) ? place.aliases : []),
  ].filter(Boolean).join(' ').toLocaleLowerCase()
}

function normalizeSearchOptions(options = {}) {
  const bbox = parseBbox(options.bbox)
  const center = parseCenter(options.lon, options.lat)
  if (options.sort === 'distance' && !center) throw invalidCenter()
  if (options.sort && !['relevance', 'distance'].includes(options.sort)) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '检索排序方式不合法')
  }
  return {
    bbox,
    center,
    sort: String(options.sort || '') === 'distance' && center
      ? 'distance'
      : 'relevance',
  }
}

export function parseBbox(value) {
  if (!value) return null
  const parts = String(value).split(',').map(part => part.trim() ? Number(part) : NaN)
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '检索 bbox 不合法')
  }
  const [minLon, minLat, maxLon, maxLat] = parts
  if (minLon > maxLon || minLat > maxLat
    || minLon < -180 || maxLon > 180
    || minLat < -90 || maxLat > 90) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '检索 bbox 不合法')
  }
  return [minLon, minLat, maxLon, maxLat]
}

function parseCenter(lon, lat) {
  const missing = part => part == null || String(part).trim() === ''
  if (missing(lon) && missing(lat)) return null
  if (missing(lon) || missing(lat)) throw invalidCenter()
  const centerLon = Number(lon)
  const centerLat = Number(lat)
  if (!Number.isFinite(centerLon) || !Number.isFinite(centerLat)
    || centerLon < -180 || centerLon > 180
    || centerLat < -90 || centerLat > 90) {
    throw invalidCenter()
  }
  return [centerLon, centerLat]
}
