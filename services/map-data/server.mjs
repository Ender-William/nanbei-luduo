import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { brotliCompressSync, gzipSync } from 'node:zlib'

import {
  MapDataStoreError,
  createFileStore,
  catalogForView,
  createFixtureStore,
} from './store.mjs'
import { buildSpriteMetadata, buildSpriteSvg } from './sprite.mjs'
import { buildFontManifest, fontAsset } from './fonts.mjs'
import {
  FeatureAtError,
  findFeatureAt,
  featureSource,
  lonLatToTile,
} from './feature-at.mjs'
import { loadRegionCatalog } from './regions.mjs'
import { readQuery } from './json-query.mjs'

const TILE_CACHE_CONTROL = 'public, max-age=300, must-revalidate'

/**
 * 创建独立地图数据服务；服务只返回矢量/元数据，不返回地图图片。
 *
 * 未配置 dataRoot 时使用固定 fixture；配置后只读取运行时挂载的只读
 * 区域包目录，不会静默回落到 fixture。
 */
export function createMapDataServer(options = {}) {
  const store = options.store
    ?? (options.dataRoot
      ? createFileStore(options.dataRoot)
      : createFixtureStore())
  const regionCatalog = options.regionCatalog ?? loadRegionCatalog()
  const server = createServer(async (request, response) => {
    try {
      await route(request, response, store, regionCatalog)
    } catch (error) {
      if (error instanceof MapDataStoreError) {
        return sendError(response, error.status, error.code, error.message)
      }
      return sendError(
        response,
        500,
        'MAP_DATA_500',
        error instanceof Error ? error.message : String(error),
      )
    }
  })
  server.on('close', () => store.close?.())
  return server
}

async function route(request, response, store, regionCatalog) {
  const url = new URL(request.url ?? '/', 'http://map-data.local')
  const method = request.method ?? 'GET'
  const spatialQuery = url.pathname === '/v1/search' || url.pathname === '/v1/feature'
  if (method === 'POST' && spatialQuery) {
    for (const [key, value] of await readQuery(request)) url.searchParams.set(key, value)
  } else if (method !== 'GET' && method !== 'HEAD') {
    return sendError(response, 405, 'MAP_DATA_405', '此资源不支持该方法')
  }
  if ((spatialQuery || url.pathname === '/v1/catalog') && url.searchParams.has('region')) {
    return sendError(response, 400, 'MAP_DATA_400', '浏览接口按地理位置读取地图')
  }
  const head = method === 'HEAD'
  if (url.pathname === '/healthz') {
    return sendJson(response, 200, store.health(), head, 'no-store')
  }
  if (url.pathname === '/v1/catalog') {
    return sendJson(response, 200, catalogForView(store.catalog(), url.searchParams), head, 'no-cache')
  }
  if (url.pathname === '/v1/catalog/regions') {
    return sendJson(response, 200, regionCatalog, head, 'no-cache')
  }
  if (url.pathname === '/v1/search') {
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

  const spriteJsonMatch = url.pathname.match(/^\/v1\/sprite\/([^/]+)\.json$/)
  if (spriteJsonMatch) {
    try {
      return sendJson(
        response,
        200,
        buildSpriteMetadata(decodeURIComponent(spriteJsonMatch[1])),
        head,
        'public, max-age=300, must-revalidate',
      )
    } catch (error) {
      return sendError(response, 404, 'MAP_DATA_SPRITE_404', error.message)
    }
  }

  const spriteSvgMatch = url.pathname.match(/^\/v1\/sprite\/([^/]+)\.svg$/)
  if (spriteSvgMatch) {
    try {
      const svg = buildSpriteSvg(decodeURIComponent(spriteSvgMatch[1]))
      response.writeHead(200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'content-length': Buffer.byteLength(svg),
        'cache-control': 'public, max-age=300, must-revalidate',
      })
      response.end(head ? undefined : svg)
      return
    } catch (error) {
      return sendError(response, 404, 'MAP_DATA_SPRITE_404', error.message)
    }
  }

  if (url.pathname === '/v1/fonts/manifest.json') {
    return sendJson(
      response,
      200,
      buildFontManifest(),
      head,
      'public, max-age=300, must-revalidate',
    )
  }

  if (url.pathname === '/v1/feature') {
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
      const payload = store.tile(
        region,
        style,
        tile.z,
        tile.x,
        tile.y,
        source,
      )
      const feature = findFeatureAt(
        payload.data,
        tile,
        lon,
        lat,
        tolerance,
      )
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

  const fontMatch = url.pathname.match(/^\/v1\/fonts\/([^/]+\.woff2)$/)
  if (fontMatch) {
    const file = decodeURIComponent(fontMatch[1])
    const body = fontAsset(file)
    if (!body) {
      return sendError(
        response,
        404,
        'MAP_DATA_FONT_404',
        '地图字体不存在',
      )
    }
    const etag = `"${file.replace(/\.woff2$/, '')}-v1"`
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, {
        'cache-control': 'public, max-age=31536000, immutable',
        etag,
      })
      response.end()
      return
    }
    response.writeHead(200, {
      'content-type': 'font/woff2',
      'content-length': body.length,
      'cache-control': 'public, max-age=31536000, immutable',
      etag,
    })
    response.end(head ? undefined : body)
    return
  }

  const manifestMatch = url.pathname.match(
    /^\/v1\/packages\/([^/]+)\/manifest$/,
  )
  if (manifestMatch) {
    return sendJson(
      response,
      200,
      store.manifest(decodeURIComponent(manifestMatch[1])),
      head,
      'no-cache',
    )
  }

  const tileMatch = url.pathname.match(
    /^\/v1\/packages\/([^/]+)\/tiles\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.mvt$/,
  )
  if (tileMatch) {
    const region = decodeURIComponent(tileMatch[1])
    const style = decodeURIComponent(tileMatch[2])
    const [z, x, y] = tileMatch.slice(3).map(Number)
    const tile = store.tile(region, style, z, x, y)
    const requestedVersion = url.searchParams.get('v')
    if (
      requestedVersion
      && tile.version
      && requestedVersion !== tile.version
    ) {
      return sendError(
        response,
        409,
        'MAP_DATA_VERSION_409',
        '地图包版本已更新，请刷新目录',
      )
    }
    return sendTile(request, response, head, tile)
  }

  return sendError(response, 404, 'MAP_DATA_404', '资源不存在')
}

function sendTile(request, response, head, tile) {
  const etag = tile.etag
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, {
      'cache-control': TILE_CACHE_CONTROL,
      vary: 'Accept-Encoding',
      etag,
      'accept-ranges': 'bytes',
    })
    response.end()
    return
  }
  const encoded = compressTile(tile.data, request.headers['accept-encoding'])
  const range = encoded.contentEncoding
    ? null
    : parseRange(request.headers.range, encoded.body.length)
  if (range) {
    const body = encoded.body.subarray(range.start, range.end + 1)
    const headers = tileHeaders(encoded, etag, body.length)
    headers['content-range'] = `bytes ${range.start}-${range.end}/${encoded.body.length}`
    response.writeHead(206, headers)
    response.end(head ? undefined : body)
    return
  }
  const headers = tileHeaders(encoded, etag, encoded.body.length)
  response.writeHead(200, headers)
  response.end(head ? undefined : encoded.body)
}

function compressTile(data, acceptEncoding = '') {
  const encoding = String(acceptEncoding)
  if (encoding.includes('br')) {
    return {
      body: brotliCompressSync(data),
      contentEncoding: 'br',
    }
  }
  if (encoding.includes('gzip')) {
    return {
      body: gzipSync(data),
      contentEncoding: 'gzip',
    }
  }
  return { body: data, contentEncoding: null }
}

function tileHeaders(encoded, etag, contentLength) {
  const headers = {
    'content-type': 'application/vnd.mapbox-vector-tile',
    'cache-control': TILE_CACHE_CONTROL,
    vary: 'Accept-Encoding',
    etag,
    'accept-ranges': 'bytes',
    'content-length': contentLength,
  }
  if (encoded.contentEncoding) {
    headers['content-encoding'] = encoded.contentEncoding
  }
  return headers
}

function parseRange(header, length) {
  if (!header) return null
  const match = String(header).match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return null
  const start = match[1] ? Number(match[1]) : null
  const end = match[2] ? Number(match[2]) : null
  if (start === null && end === null) return null
  if (start === null) {
    const suffix = Math.min(end ?? 0, length)
    return { start: length - suffix, end: length - 1 }
  }
  if (start >= length) return null
  const safeEnd = end === null ? length - 1 : Math.min(end, length - 1)
  if (safeEnd < start) return null
  return { start, end: safeEnd }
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
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': cacheControl,
  })
  response.end(head ? undefined : data)
}

function sendError(response, status, code, message) {
  return sendJson(response, status, {
    error: { code, message },
  }, false, 'no-store')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const host = process.env.MAP_DATA_HOST ?? '127.0.0.1'
  const port = Number(process.env.MAP_DATA_PORT ?? 8081)
  const dataRoot = String(process.env.MAP_DATA_ROOT || '').trim()
  const server = createMapDataServer(
    dataRoot ? { dataRoot } : undefined,
  )
  server.listen(port, host, () => {
    console.log(`map-data listening on ${host}:${port}`)
  })
}
