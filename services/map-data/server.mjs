import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import {
  MapDataStoreError,
  createFileStore,
  catalogForView,
  createFixtureStore,
} from './store.mjs'
import { buildSpriteMetadata, buildSpriteSvg } from './sprite.mjs'
import { resource, sendResource } from './resource-response.mjs'
import { createDisplay } from './display.mjs'
import {
  FeatureAtError,
  findFeatureAt,
  featureSource,
  lonLatToTile,
} from './feature-at.mjs'
import { readQuery } from './json-query.mjs'
import { selectMvtLayers } from './mvt-layers.mjs'

import { allowedMethods, applyCors, matchesEtag, readHttpPolicy } from './http-policy.mjs'
import { entityTag, sendTile, tileVersionHeader } from './tile-response.mjs'

/**
 * 创建独立地图数据服务；服务只返回矢量/元数据，不返回地图图片。
 *
 * 未配置 dataRoot 时使用固定 fixture；配置后只读取运行时挂载的只读
 * 区域包目录，不会静默回落到 fixture。
 */
export function createMapDataServer(options = {}) {
  const display = createDisplay(options)
  const store = options.store
    ?? (options.dataRoot
      ? createFileStore(options.dataRoot)
      : createFixtureStore())
  const policy = readHttpPolicy(options)
  const server = createServer(async (request, response) => {
    try {
      await route(request, response, store, display, policy)
    } catch (error) {
      return reportFailure(error, response, options.onError)
    }
  })
  server.on('close', () => store.close?.())
  return server
}

function reportFailure(error, response, notify) {
  if (response.headersSent) return response.destroy()
  const known = error instanceof MapDataStoreError
  const status = known ? error.status : 500
  const code = known ? error.code : 'MAP_DATA_500'
  if (status < 500) return sendError(response, status, code, error.message)
  try {
    notify?.({ status, code, correlationId: response.getHeader('x-correlation-id') })
  } catch {
    // 诊断接收方的异常不能改变对客户端的响应。
  }
  const message = status === 503 ? '地图数据暂时不可用' : '读取地图数据失败'
  return sendError(response, status, code, message)
}

function requestUrl(request) {
  try {
    const url = new URL(request.url ?? '/', 'http://map-data.local')
    decodeURI(url.pathname)
    return url
  } catch {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '请求路径不合法')
  }
}

function readiness(store) {
  try {
    return store.readiness?.() ?? store.health()
  } catch {
    throw new MapDataStoreError(503, 'MAP_DATA_READY_503', '地图数据暂时不可用')
  }
}

async function route(request, response, store, display, policy) {
  applyCors(response, request.headers.origin, policy)
  response.setHeader(
    'x-correlation-id',
    safeCorrelationId(request.headers['x-correlation-id']),
  )
  const url = requestUrl(request)
  const method = request.method ?? 'GET'
  const spatialQuery = url.pathname === '/v1/search' || url.pathname === '/v1/feature'
  if (method === 'OPTIONS') {
    response.writeHead(204, {
      'access-control-allow-methods': allowedMethods(spatialQuery),
      'access-control-allow-headers': policy.headers,
      'cache-control': 'no-store',
    })
    response.end()
    return
  }
  if (method === 'POST' && spatialQuery) {
    for (const [key, value] of await readQuery(request)) url.searchParams.set(key, value)
  } else if (method !== 'GET' && method !== 'HEAD') {
    response.setHeader('allow', allowedMethods(spatialQuery))
    return sendError(response, 405, 'MAP_DATA_405', '此资源不支持该方法')
  }
  if ((spatialQuery || url.pathname === '/v1/catalog') && url.searchParams.has('region')) {
    return sendError(response, 400, 'MAP_DATA_400', '浏览接口按地理位置读取地图')
  }
  return serve(url, request, response, store, display, policy)
}

function serve(url, request, response, store, display, policy) {
  const head = request.method === 'HEAD'
  if (url.pathname === '/healthz') {
    return sendJson(response, 200, store.health(), head, 'no-store')
  }
  if (url.pathname === '/readyz') return sendJson(response, 200, readiness(store), head, 'no-store')
  if (url.pathname === '/v1/catalog') {
    return sendResource(request, response, resource(catalogForView(store.catalog(), url.searchParams)))
  }
  if (url.pathname === '/v1/catalog/regions') {
    return sendResource(request, response, display.catalog)
  }
  if (url.pathname === '/v1/search') return sendSearch(url, store, response, head)
  if (url.pathname === '/v1/feature') return sendFeature(url, store, response, head)
  if (url.pathname.startsWith('/v1/sprite/')) return sendSprite(url, request, response)
  if (url.pathname.startsWith('/v1/fonts/')) return sendFont(url, request, response, display)
  if (url.pathname.startsWith('/v1/packages/')) {
    return sendPackage(url, store, request, response, head, policy)
  }
  return missing(response)
}

function missing(response) {
  return sendError(response, 404, 'MAP_DATA_404', '资源不存在')
}

function sendSearch(url, store, response, head) {
  const query = url.searchParams.get('q') ?? ''
  const category = url.searchParams.get('category') ?? ''
  const limit = url.searchParams.get('limit')
  const searchOptions = {
    bbox: url.searchParams.get('bbox') ?? '',
    lon: url.searchParams.get('lon') ?? '',
    lat: url.searchParams.get('lat') ?? '',
    sort: url.searchParams.get('sort') ?? '',
  }
  return sendJson(response, 200, store.searchAll(query, category, limit, searchOptions), head, 'no-store')
}

function sendSprite(url, request, response) {
  const match = url.pathname.match(/^\/v1\/sprite\/([^/]+)\.(json|svg)$/)
  if (!match) return missing(response)
  const style = decodeURIComponent(match[1])
  try {
    const value = match[2] === 'json'
      ? resource(buildSpriteMetadata(style))
      : resource(buildSpriteSvg(style), 'image/svg+xml; charset=utf-8')
    return sendResource(request, response, value)
  } catch (error) {
    return sendError(response, 404, 'MAP_DATA_SPRITE_404', error.message)
  }
}

function sendFeature(url, store, response, head) {
  try {
    const z = numberParam(url, 'z')
    const lon = numberParam(url, 'lon')
    const lat = numberParam(url, 'lat')
    const tolerance = url.searchParams.has('tolerance')
      ? numberParam(url, 'tolerance')
      : 8
    const viewTile = lonLatToTile(lon, lat, z)
    const source = featureSource(store.catalog().packages, lon, lat, z)
    if (!source) return sendJson(response, 200, { provider: 'local', region_code: null,
      package_version: null, tile: null, feature: null }, head, 'no-store')
    const region = source.region_code
    const style = source.style_profile
    const tile = z <= source.max_zoom ? viewTile : lonLatToTile(lon, lat, source.max_zoom)
    const payload = store.tile(region, style, tile.z, tile.x, tile.y, source)
    const sourceTolerance = tolerance / (2 ** (z - tile.z))
    const feature = findFeatureAt(payload.data, tile, lon, lat, sourceTolerance)
    return sendJson(response, 200, {
      provider: 'local',
      region_code: region,
      package_version: payload.version,
      style,
      tile,
      query: { lon, lat, tolerance },
      feature,
    }, head, 'no-store')
  } catch (error) {
    if (error instanceof FeatureAtError) {
      return sendError(response, 400, 'MAP_DATA_400', error.message)
    }
    throw error
  }
}

function sendFont(url, request, response, display) {
  if (url.pathname === '/v1/fonts/manifest.json') {
    return sendResource(request, response, display.manifest)
  }
  const match = url.pathname.match(/^\/v1\/fonts\/([^/]+\.woff2)$/)
  if (!match) return missing(response)
  const font = display.fonts.get(decodeURIComponent(match[1]))
  if (!font) return sendError(response, 404, 'MAP_DATA_FONT_404', '地图字体不存在')
  const hash = url.searchParams.get('sha256')
  if (hash !== null && hash !== font.sha256) {
    return sendError(response, 409, 'MAP_DATA_VERSION_409', '字体已更新，请刷新清单')
  }
  return sendResource(request, response, font, Boolean(hash))
}

function currentPackage(store, region, url) {
  const manifest = store.manifest(region)
  const version = url.searchParams.get('v')
  if (version && version !== manifest.package_version) {
    throw new MapDataStoreError(409, 'MAP_DATA_VERSION_409', '地图包版本已更新，请刷新目录')
  }
  return manifest
}

function sendPackage(url, store, request, response, head, policy) {
  const metadata = url.pathname.match(/^\/v1\/packages\/([^/]+)\/(manifest|capabilities|layers)$/)
  if (metadata) {
    const region = decodeURIComponent(metadata[1])
    const action = metadata[2]
    const data = action === 'layers' ? { layers: store.layers(region) } : store[action](region)
    return sendJson(response, 200, data, head, 'no-cache')
  }
  const terrainMatch = url.pathname.match(
    /^\/v1\/packages\/([^/]+)\/terrain\/(\d+)\/(\d+)\/(\d+)\.(dem|png)$/,
  )
  if (terrainMatch) {
    const region = decodeURIComponent(terrainMatch[1])
    const manifest = currentPackage(store, region, url)
    const [z, x, y] = terrainMatch.slice(2, 5).map(Number)
    const terrain = store.terrain(region, z, x, y, manifest, terrainMatch[5])
    return sendTerrainTile(request, response, head, terrain, policy)
  }

  const tileMatch = url.pathname.match(
    /^\/v1\/packages\/([^/]+)\/tiles\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.mvt$/,
  )
  if (tileMatch) {
    const region = decodeURIComponent(tileMatch[1])
    const style = decodeURIComponent(tileMatch[2])
    const [z, x, y] = tileMatch.slice(3).map(Number)
    const manifest = currentPackage(store, region, url)
    const tile = store.tile(region, style, z, x, y, manifest)
    return sendTile(request, response, head, selectMvtLayers(tile, url.searchParams), policy)
  }
  return missing(response)
}

function sendTerrainTile(request, response, head, tile, policy) {
  const etag = entityTag(tile, 'identity')
  response.setHeader('etag', etag)
  response.setHeader('cache-control', policy.cacheControl)
  response.setHeader('x-map-package-version', tileVersionHeader(tile.version))
  if (matchesEtag(request.headers['if-none-match'], etag)) {
    response.writeHead(304)
    return response.end()
  }
  response.writeHead(200, {
    'content-type': tile.contentType,
    'content-length': tile.data.length,
  })
  response.end(head ? undefined : tile.data)
}

function numberParam(url, name) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') {
    throw new FeatureAtError(`feature 缺少 ${name}`)
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new FeatureAtError(`feature ${name} 不合法`)
  }
  return value
}

function sendJson(response, status, body, head = false, cacheControl = 'no-store') {
  const data = JSON.stringify(body)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': cacheControl,
  }
  response.writeHead(status, headers)
  response.end(head ? undefined : data)
}

function sendError(response, status, code, message) {
  return sendJson(response, status, {
    error: { code, message },
  }, false, 'no-store')
}

function safeCorrelationId(value) {
  if (typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    return value
  }
  return randomUUID()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const host = process.env.MAP_DATA_HOST ?? '127.0.0.1'
  const port = Number(process.env.MAP_DATA_PORT ?? 8081)
  const dataRoot = String(process.env.MAP_DATA_ROOT || '').trim()
  const displayRoot = process.env.MAP_DISPLAY_ROOT?.trim()
  const server = createMapDataServer(
    { dataRoot, displayRoot, onError: event => console.error(JSON.stringify(event)) },
  )
  server.listen(port, host, () => {
    console.log(`map-data listening on ${host}:${port}`)
  })
}
