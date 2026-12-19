import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { MapDataStoreError, assertRegion, createPackageCatalog, safeJoin } from './package-catalog.mjs'
export { MapDataStoreError } from './package-catalog.mjs'

import { buildEmptyTile, buildFixtureTile } from './fixture.mjs'
import { SearchStore, parseBbox, searchFixture } from './search-store.mjs'
import {
  manifestCapabilities,
  manifestLayers,
  normalizeManifestCapabilities,
} from './capabilities.mjs'

const STYLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_ZOOM = 22
const SERVICE_VERSION = '0.2.0'

const FIXTURE_MANIFEST = normalizeManifestCapabilities({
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
})

const FIXTURE_PLACES = [
  { id: 'beijing', name: '北京', category: 'tourism', lon: 116.4074, lat: 39.9042 },
  { id: 'shanghai', name: '上海', category: 'tourism', lon: 121.4737, lat: 31.2304 },
]

const FIXTURE_TILE = buildFixtureTile()
const EMPTY_TILE = buildEmptyTile()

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
  const catalog = createPackageCatalog(dataRoot)
  const { readManifest, readCatalog, manifestDirectories, lastCount } = catalog
  const search = new SearchStore(catalog)
  return {
    mode: 'files',
    health() {
      return {
        service: 'map-data',
        status: 'ok',
        render_mode: 'browser',
        vector_only: true,
        version: SERVICE_VERSION,
        packages: lastCount(),
      }
    },
    readiness() {
      const packages = readCatalog(true)
      return {
        ...this.health(),
        status: 'ready',
        checks: { catalog: 'ok' },
        packages: packages.length,
      }
    },
    catalog() {
      return { packages: readCatalog() }
    },
    manifest(region) {
      return readManifest(region)
    },
    capabilities(region) {
      return manifestCapabilities(readManifest(region))
    },
    layers(region) {
      return manifestLayers(readManifest(region))
    },
    terrain(region, z, x, y, manifest = readManifest(region), requestedExtension) {
      validateTile(z, x, y)
      const capability = manifest.terrain
      if (!capability?.enabled) {
        throw new MapDataStoreError(
          404,
          'MAP_DATA_TERRAIN_404',
          '地图包未提供地形数据',
        )
      }
      if (z < capability.min_zoom || z > capability.max_zoom) {
        throw new MapDataStoreError(
          404,
          'MAP_DATA_TERRAIN_404',
          '该层级没有地形瓦片',
        )
      }
      const extension = capability.format === 'dem-rgb' ? 'png' : 'dem'
      if (requestedExtension && requestedExtension !== extension) {
        throw new MapDataStoreError(404, 'MAP_DATA_TERRAIN_404', '地形瓦片格式不匹配')
      }
      const terrainPath = safeJoin(
        manifestDirectories.get(manifest),
        'terrain',
        String(z),
        String(x),
        String(y) + '.' + extension,
      )
      if (!existsSync(terrainPath)) {
        throw new MapDataStoreError(
          404,
          'MAP_DATA_TERRAIN_404',
          '地形瓦片不存在',
        )
      }
      const data = readFileSync(terrainPath)
      return {
        data,
        version: manifest.package_version,
        etag: '"' + manifest.package_version + '-terrain-'
          + z + '-' + x + '-' + y + '"',
        contentType: extension === 'png'
          ? 'image/png'
          : 'application/octet-stream',
      }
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
    search: search.search.bind(search),
    searchAll: search.searchAll.bind(search),
    searchDatabaseOpenCount: () => search.opens,
    close: () => search.close(),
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
    readiness() {
      return {
        ...this.health(),
        status: 'ready',
        checks: { catalog: 'ok' },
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
    capabilities(region) {
      this.manifest(region)
      return manifestCapabilities(FIXTURE_MANIFEST)
    },
    layers(region) {
      this.manifest(region)
      return manifestLayers(FIXTURE_MANIFEST)
    },
    terrain() {
      throw new MapDataStoreError(
        404,
        'MAP_DATA_TERRAIN_404',
        '地图包未提供地形数据',
      )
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
    search(region, query, category, limit, searchOptions) {
      this.manifest(region)
      return searchFixture(FIXTURE_MANIFEST, FIXTURE_PLACES, query, category, limit, searchOptions)
    },
    searchAll(query, category, limit, searchOptions) {
      const result = this.search(FIXTURE_MANIFEST.region_code, query, category, limit, searchOptions)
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

function manifestStyles(manifest) {
  if (Array.isArray(manifest.styles) && manifest.styles.length > 0) {
    return manifest.styles
  }
  return [manifest.style_profile]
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
