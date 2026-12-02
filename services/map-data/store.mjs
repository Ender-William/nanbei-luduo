import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { buildEmptyTile, buildFixtureTile } from './fixture.mjs'
import {
  openSearchDatabase,
  SEARCH_DB_FILENAME,
  SEARCH_FORMAT,
  SearchIndexError,
} from './search-db.mjs'

const REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/
const STYLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_ZOOM = 22
const MAX_SEARCH_RESULTS = 100
const MAX_OPEN_SEARCH_DATABASES = 8
const SERVICE_VERSION = '0.2.0'

const FIXTURE_MANIFEST = {
  format: 'mvt',
  region_code: 'fixture-region',
  region_name: '固定测试区域',
  parent_code: null,
  level: 'global',
  bbox: [-180, -85.05112878, 180, 85.05112878],
  package_version: 'fixture-1',
  style_profile: 'default-light',
  style_version: 'fixture-1',
  min_zoom: 0,
  max_zoom: 0,
  tile_path: '/v1/packages/fixture-region/tiles/default-light/{z}/{x}/{y}.mvt',
  search_index_version: 'fixture-1',
  attribution: 'Map data © OpenStreetMap contributors',
}

const FIXTURE_PLACES = [
  { id: 'beijing', name: '北京', category: 'tourism', lon: 116.4074, lat: 39.9042 },
  { id: 'shanghai', name: '上海', category: 'tourism', lon: 121.4737, lat: 31.2304 },
]

const FIXTURE_TILE = buildFixtureTile()
const EMPTY_TILE = buildEmptyTile()

export class MapDataStoreError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * 读取只读区域包目录。
 *
 * 目录约定：
 *   <root>/<region>/manifest.json
 *   <root>/<region>/tiles/<z>/<x>/<y>.mvt
 *   <root>/<region>/search.json
 *
 * 包目录由运行时挂载，服务不写入、不下载、不修改。
 */
export function createFileStore(root) {
  if (!String(root || '').trim()) {
    throw new Error('MAP_DATA_ROOT 不能为空')
  }
  const dataRoot = resolve(String(root || ''))
  let closed = false
  // Pin every request to the directory from which its manifest was read.
  const manifestDirectories = new WeakMap()
  function readCatalog() {
    if (!existsSync(dataRoot) || !statSync(dataRoot).isDirectory()) return []
    const packages = []
    for (const entry of readdirSync(dataRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !REGION_PATTERN.test(entry.name)) continue
      try {
        packages.push(readManifest(entry.name))
      } catch (error) {
        if (error instanceof MapDataStoreError) continue
        throw error
      }
    }
    return packages.sort((left, right) =>
      left.region_code.localeCompare(right.region_code),
    )
  }

  function readManifest(region) {
    assertRegion(region)
    const directory = packageDirectory(region)
    const path = safeJoin(directory, 'manifest.json')
    if (!existsSync(path)) {
      throw new MapDataStoreError(404, 'MAP_DATA_PACKAGE_404', '地图包不存在')
    }
    const manifest = readJson(path)
    validateManifest(manifest, region)
    manifestDirectories.set(manifest, directory)
    return manifest
  }

  function packageDirectory(region) {
    assertRegion(region)
    const anchor = safeJoin(dataRoot, region)
    const pointer = safeJoin(anchor, '.active.json')
    if (!existsSync(pointer)) return anchor
    const state = readJson(pointer)
    if (state.deleted) throw new MapDataStoreError(404, 'MAP_DATA_PACKAGE_404', '地图包已移除')
    if (state.current === null) return anchor
    if (!/^[0-9a-f]{32}$/.test(state.current)) {
      throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', '区域版本指针无效')
    }
    return safeJoin(dataRoot, '.revisions', state.current, region)
  }

  const searchIndexCache = new Map()
  const searchDatabaseCache = new Map()
  let searchDatabaseOpens = 0
  function loadSearchIndex(region, manifest) {
    const key = `${region}:${manifest.package_version}:${manifest.search_index_version}`
    const cached = searchIndexCache.get(key)
    if (cached) return cached
    const indexPath = safeJoin(manifestDirectories.get(manifest), 'search.json')
    if (!existsSync(indexPath)) {
      throw new MapDataStoreError(
        404,
        'MAP_DATA_SEARCH_404',
        '本地地图搜索索引不存在',
      )
    }
    const index = readJson(indexPath)
    for (const existing of searchIndexCache.keys()) {
      if (existing.startsWith(`${region}:`) && existing !== key) {
        searchIndexCache.delete(existing)
      }
    }
    searchIndexCache.set(key, index)
    return index
  }
  function searchFormat(region, manifest) {
    if (manifest.search_format === SEARCH_FORMAT) return 'sqlite'
    if (manifest.search_format === 'json') return 'json'
    const path = safeJoin(manifestDirectories.get(manifest), SEARCH_DB_FILENAME)
    return existsSync(path) ? 'sqlite' : 'json'
  }

  function loadSearchDatabase(region, manifest) {
    // 句柄缓存是首查去重的唯一入口：node:sqlite 的 DatabaseSync 打开是
    // 同步的，且这里从缓存未命中到写回缓存之间没有 await 让出点，因此
    // 同一区域的并发请求在事件循环中天然串行，只会打开一次句柄；
    // `searchDatabaseOpens` 仅用于回归断言，不参与路由响应。
    const key = `${region}:${manifest.package_version}:${manifest.search_index_version}`
    const cached = searchDatabaseCache.get(key)
    if (cached) {
      searchDatabaseCache.delete(key)
      searchDatabaseCache.set(key, cached)
      return cached
    }
    const path = safeJoin(manifestDirectories.get(manifest), SEARCH_DB_FILENAME)
    const index = openSearchDatabase(path)
    searchDatabaseOpens += 1
    for (const existing of searchDatabaseCache.keys()) {
      if (existing.startsWith(`${region}:`) && existing !== key) {
        searchDatabaseCache.get(existing)?.close()
        searchDatabaseCache.delete(existing)
      }
    }
    searchDatabaseCache.set(key, index)
    while (searchDatabaseCache.size > MAX_OPEN_SEARCH_DATABASES) {
      const oldestKey = searchDatabaseCache.keys().next().value
      searchDatabaseCache.get(oldestKey)?.close()
      searchDatabaseCache.delete(oldestKey)
    }
    return index
  }

  function loadSearchSource(region, manifest) {
    if (searchFormat(region, manifest) === 'sqlite') {
      return {
        kind: 'sqlite',
        index: loadSearchDatabase(region, manifest),
      }
    }
    return {
      kind: 'json',
      index: loadSearchIndex(region, manifest),
    }
  }

  function searchOne(
    region,
    manifest,
    query,
    category,
    limit,
    options,
  ) {
    const source = loadSearchSource(region, manifest)
    if (source.kind === 'json') {
      return searchJsonIndex(
        source.index,
        manifest,
        query,
        category,
        limit,
        options,
      )
    }
    try {
      return source.index.search({
        query,
        category,
        limit,
        bbox: options.bbox,
        center: options.center,
        sort: options.sort,
      })
    } catch (error) {
      if (!(error instanceof SearchIndexError)) throw error
      const status = error.code === 'MAP_DATA_SEARCH_404' ? 404 : 500
      throw new MapDataStoreError(status, error.code, error.message)
    }
  }
  for (const manifest of readCatalog()) {
    try {
      if (searchFormat(manifest.region_code, manifest) === 'json') {
        loadSearchIndex(manifest.region_code, manifest)
      }
    } catch {
      // 缺失索引不影响服务启动；查询时再返回明确错误。
    }
  }

  return {
    mode: 'files',
    health() {
      return {
        service: 'map-data',
        status: 'ok',
        render_mode: 'browser',
        vector_only: true,
        version: SERVICE_VERSION,
        packages: readCatalog().length,
      }
    },
    catalog() {
      return { packages: readCatalog() }
    },
    manifest(region) {
      return readManifest(region)
    },
    tile(region, style, z, x, y, manifest = readManifest(region)) {
      validateStyle(style)
      validateTile(z, x, y)
      const styles = manifestStyles(manifest)
      if (!styles.includes(style)) {
        throw new MapDataStoreError(404, 'MAP_DATA_STYLE_404', '地图样式不存在')
      }
      if (z < manifest.min_zoom || z > manifest.max_zoom) {
        throw new MapDataStoreError(404, 'MAP_DATA_TILE_404', '该层级没有瓦片')
      }
      const tilePath = safeJoin(
        manifestDirectories.get(manifest),
        'tiles',
        String(z),
        String(x),
        `${String(y)}.mvt`,
      )
      if (!existsSync(tilePath)) {
        return {
          data: EMPTY_TILE,
          etag: `"${manifest.package_version}-${z}-${x}-${y}-empty"`,
          version: manifest.package_version,
        }
      }
      return {
        data: readFileSync(tilePath),
        etag: `"${manifest.package_version}-${z}-${x}-${y}"`,
        version: manifest.package_version,
      }
    },
    search(region, query, category, limit, searchOptions = {}) {
      const manifest = readManifest(region)
      const options = normalizeSearchOptions(searchOptions)
      const payload = searchOne(
        region,
        manifest,
        query,
        category,
        limit,
        options,
      )
      return {
        provider: 'local',
        scope: region,
        index_version: payload.index_version,
        results: payload.results.map(publicResult),
      }
    },
    searchAll(query, category, limit, searchOptions = {}) {
      const wantedLimit = normalizeLimit(limit)
      const text = String(query || '').trim().toLocaleLowerCase()
      const options = normalizeSearchOptions(searchOptions)
      const results = []
      const seen = new Set()
      for (const manifest of readCatalog()) {
        const region = manifest.region_code
        let payload
        try {
          payload = searchOne(
            region,
            manifest,
            query,
            category,
            MAX_SEARCH_RESULTS,
            options,
          )
        } catch (error) {
          if (error instanceof MapDataStoreError) continue
          throw error
        }
        for (const place of payload.results) {
          const key = [
            place.name,
            Number(place.lon).toFixed(4),
            Number(place.lat).toFixed(4),
          ].join('|')
          if (seen.has(key)) continue
          seen.add(key)
          const row = {
            ...publicResult(place),
            region_code: region,
            region_name: manifest.region_name,
          }
          results.push(row)
        }
      }
      results.sort((left, right) => {
        if (options.sort === 'distance') {
          return left.distance_km - right.distance_km
        }
        const score = relevance(left, text) - relevance(right, text)
        return score || String(left.name).localeCompare(String(right.name))
      })
      return {
        provider: 'local',
        scope: 'all',
        index_version: 'global',
        results: results.slice(0, wantedLimit),
      }
    },
    /** 已打开的检索库句柄总数；仅供诊断与并发契约测试。 */
    searchDatabaseOpenCount() {
      return searchDatabaseOpens
    },
    close() {
      if (closed) return
      closed = true
      for (const index of searchDatabaseCache.values()) index.close()
      searchDatabaseCache.clear()
      searchIndexCache.clear()
    },
  }
}

/** 固定测试包；仅在未配置 MAP_DATA_ROOT 时启用。 */
export function createFixtureStore() {
  return {
    mode: 'fixture',
    health() {
      return {
        service: 'map-data',
        status: 'ok',
        render_mode: 'browser',
        vector_only: true,
        version: SERVICE_VERSION,
        packages: 1,
      }
    },
    catalog() {
      return { packages: [FIXTURE_MANIFEST] }
    },
    manifest(region) {
      assertRegion(region)
      if (region !== FIXTURE_MANIFEST.region_code) {
        throw new MapDataStoreError(404, 'MAP_DATA_PACKAGE_404', '地图包不存在')
      }
      return FIXTURE_MANIFEST
    },
    tile(region, style, z, x, y) {
      this.manifest(region)
      validateStyle(style)
      validateTile(z, x, y)
      if (style !== FIXTURE_MANIFEST.style_profile) {
        throw new MapDataStoreError(404, 'MAP_DATA_STYLE_404', '地图样式不存在')
      }
      if (z !== 0 || x !== 0 || y !== 0) {
        throw new MapDataStoreError(400, 'MAP_DATA_400', '测试包只提供 0/0/0')
      }
      return {
        data: FIXTURE_TILE,
        etag: `"${FIXTURE_MANIFEST.package_version}-${z}-${x}-${y}"`,
        version: FIXTURE_MANIFEST.package_version,
      }
    },
    search(region, query, category, limit) {
      this.manifest(region)
      const text = String(query || '').trim().toLocaleLowerCase()
      const wantedCategory = String(category || '').trim()
      const wantedLimit = normalizeLimit(limit)
      const results = FIXTURE_PLACES
        .filter((place) => !wantedCategory || place.category === wantedCategory)
        .filter((place) => !text || place.name.toLocaleLowerCase().includes(text))
        .slice(0, wantedLimit)
      return {
        provider: 'local',
        scope: region,
        index_version: FIXTURE_MANIFEST.search_index_version,
        results,
      }
    },
    searchAll(query, category, limit) {
      const result = this.search(
        FIXTURE_MANIFEST.region_code, query, category, limit,
      )
      return {
        ...result,
        scope: 'all',
        results: result.results.map((place) => ({
          ...place,
          region_code: FIXTURE_MANIFEST.region_code,
          region_name: FIXTURE_MANIFEST.region_name,
        })),
      }
    },
    /** fixture 不打开 SQLite 索引，固定返回 0。 */
    searchDatabaseOpenCount() {
      return 0
    },
    close() {},
  }
}

export function validateRegion(region) {
  assertRegion(region)
}

export function validateStyle(style) {
  if (!STYLE_PATTERN.test(String(style || ''))) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '地图样式不合法')
  }
}

export function validateTile(z, x, y) {
  if (!Number.isInteger(z) || z < 0 || z > MAX_ZOOM) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '瓦片 z 不合法')
  }
  const count = 2 ** z
  if (!Number.isInteger(x) || x < 0 || x >= count) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '瓦片 x 不合法')
  }
  if (!Number.isInteger(y) || y < 0 || y >= count) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '瓦片 y 不合法')
  }
}

function assertRegion(region) {
  if (!REGION_PATTERN.test(String(region || ''))) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '地图区域代码不合法')
  }
}

function validateManifest(manifest, expectedRegion) {
  if (!manifest || typeof manifest !== 'object') {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 不是对象')
  }
  if (!['mvt', 'pseudos-vector'].includes(manifest.format)) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest format 不合法')
  }
  const bounds = manifest.bbox
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
    || bounds[0] < -180 || bounds[2] > 180 || bounds[1] < -90 || bounds[3] > 90
    || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', '地图包的覆盖范围不合法')
  }
  if (manifest.region_code !== expectedRegion) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 区域不一致')
  }
  if (!String(manifest.package_version || '').trim()) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 缺少版本')
  }
  if (!String(manifest.style_profile || '').trim()) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 缺少样式')
  }
  if (
    manifest.search_format !== undefined
    && manifest.search_format !== 'json'
    && manifest.search_format !== SEARCH_FORMAT
  ) {
    throw new MapDataStoreError(
      500,
      'MAP_DATA_MANIFEST_500',
      'manifest 检索索引格式不合法',
    )
  }
  if (!Number.isInteger(manifest.min_zoom) || !Number.isInteger(manifest.max_zoom)
    || manifest.min_zoom < 0 || manifest.max_zoom > MAX_ZOOM
    || manifest.min_zoom > manifest.max_zoom) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 层级不合法')
  }
}

function manifestStyles(manifest) {
  if (Array.isArray(manifest.styles) && manifest.styles.length > 0) {
    return manifest.styles
  }
  return [manifest.style_profile]
}

function normalizeLimit(value) {
  const number = Number(value ?? 10)
  if (!Number.isFinite(number) || number < 1) return 10
  return Math.min(Math.floor(number), MAX_SEARCH_RESULTS)
}

function searchJsonIndex(
  index,
  manifest,
  query,
  category,
  limit,
  options,
) {
  const places = Array.isArray(index.places) ? index.places : []
  const text = String(query || '').trim().toLocaleLowerCase()
  const wantedCategory = String(category || '').trim()
  const wantedLimit = normalizeLimit(limit)
  let results = places
    .filter((place) => !wantedCategory || place.category === wantedCategory)
    .filter((place) => !text || searchableText(place).includes(text))
  if (options.bbox) {
    results = results.filter((place) => withinBbox(place, options.bbox))
  }
  if (options.center) {
    results = results.map((place) => withDistance(place, options.center))
  }
  if (options.sort === 'distance') {
    results.sort((left, right) => left.distance_km - right.distance_km)
  }
  return {
    index_version:
      index.index_version || manifest.search_index_version || 'unknown',
    results: results.slice(0, wantedLimit),
  }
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

function relevance(place, text) {
  const name = String(place.name || '').toLocaleLowerCase()
  const aliases = (Array.isArray(place.aliases) ? place.aliases : [])
    .map((alias) => String(alias).toLocaleLowerCase())
  let match = 3
  if (text && (name === text || aliases.includes(text))) match = 0
  else if (text && name.startsWith(text)) match = 1
  else if (text && aliases.some((alias) => alias.startsWith(text))) match = 2
  const placeBias = place.layer === 'place' ? 0 : 1
  const rank = Number(place.rank) || 999
  return match * 10_000 + placeBias * 1_000 + rank
}

function normalizeSearchOptions(options) {
  const bbox = parseBbox(options.bbox)
  const center = parseCenter(options.lon, options.lat)
  return {
    bbox,
    center,
    sort: String(options.sort || '') === 'distance' && center
      ? 'distance'
      : 'relevance',
  }
}

/** Optional viewport query on the installed catalog. Max zoom is overzoomable. */
export function catalogForView(catalog, params) {
  const bbox = parseBbox(params.get('bbox'))
  const zoom = params.has('z') ? Number(params.get('z')) : MAX_ZOOM
  if (!Number.isFinite(zoom) || zoom < 0 || zoom > MAX_ZOOM || params.get('z') === '') {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '地图缩放层级不合法')
  }
  return { packages: catalog.packages.filter(p => {
    if (zoom < p.min_zoom) return false
    if (!bbox) return true
    const [west, south, east, north] = p.bbox
    return west < bbox[2] && east > bbox[0] && south < bbox[3] && north > bbox[1]
  }) }
}

function parseBbox(value) {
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
  if (lon === undefined || lon === null || lon === ''
    || lat === undefined || lat === null || lat === '') {
    return null
  }
  const centerLon = Number(lon)
  const centerLat = Number(lat)
  if (!Number.isFinite(centerLon) || !Number.isFinite(centerLat)
    || centerLon < -180 || centerLon > 180
    || centerLat < -90 || centerLat > 90) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '检索中心点不合法')
  }
  return [centerLon, centerLat]
}

function withinBbox(place, bbox) {
  const lon = Number(place.lon)
  const lat = Number(place.lat)
  return Number.isFinite(lon) && Number.isFinite(lat)
    && lon >= bbox[0] && lon <= bbox[2]
    && lat >= bbox[1] && lat <= bbox[3]
}

function withDistance(place, center) {
  return {
    ...place,
    distance_km: Math.round(
      haversineKm(center[0], center[1], Number(place.lon), Number(place.lat))
      * 100,
    ) / 100,
  }
}

function haversineKm(lon1, lat1, lon2, lat2) {
  const radians = Math.PI / 180
  const dLat = (lat2 - lat1) * radians
  const dLon = (lon2 - lon1) * radians
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * radians) * Math.cos(lat2 * radians)
    * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new MapDataStoreError(
      500,
      'MAP_DATA_MANIFEST_500',
      `JSON 读取失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function safeJoin(root, ...parts) {
  const resolvedRoot = resolve(root)
  const target = resolve(resolvedRoot, ...parts)
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${sep}`)) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '路径越界')
  }
  return target
}
