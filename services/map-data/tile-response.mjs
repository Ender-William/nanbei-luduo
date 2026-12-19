/** 处理矢量瓦片的内容协商、缓存与单段字节读取。压缩工作交给 Node 线程池。 */
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'

import { matchesEtag } from './http-policy.mjs'
import { MapDataStoreError } from './store.mjs'

const BROTLI_QUALITY = 4
const compressed = {
  gzip: promisify(gzip), br: promisify(brotliCompress),
}
const BROTLI_OPTIONS = { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } }
const ENCODINGS = ['br', 'gzip', 'identity']
const UNSATISFIABLE = Symbol('unsatisfiable')

function weights(header) {
  const result = new Map()
  for (const raw of String(header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = raw.split(';').map(value => value.trim())
    const q = params.find(value => /^q\s*=/.test(value))
    const weight = q ? Number(q.split('=')[1]) : 1
    if (name) result.set(name, weight >= 0 && weight <= 1 ? weight : 0)
  }
  return result
}

function chooseEncoding(header, policy, range) {
  const quality = weights(header)
  const wildcard = quality.get('*')
  const identity = quality.get('identity') ?? (wildcard === 0 ? 0 : 1)
  if (range && identity > 0) return 'identity'
  let best, score = 0
  for (const coding of ENCODINGS) {
    if (coding !== 'identity' && policy !== 'auto' && policy !== coding) continue
    const weight = quality.get(coding) ?? (coding === 'identity' ? 0 : wildcard ?? 0)
    if (weight > score) {
      score = weight
      best = coding
    }
  }
  if (best) return best
  if (identity > 0) return 'identity'
  throw new MapDataStoreError(406, 'MAP_DATA_406', '没有可接受的瓦片编码')
}

// 忽略无法识别或多段的范围，合法单段落在文件外时明确返回 416。
function singleRange(header, length) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '')
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1
  return start > end || start >= length ? UNSATISFIABLE : { start, end }
}

/** 版本和内容共同参与缓存标识，压缩变体使用不同的强 ETag。 */
export function entityTag(tile, encoding) {
  const digest = createHash('sha256').update(tile.etag).update(tile.data).digest('base64url')
  return '"' + digest + '-' + encoding + '"'
}

/** 非 Latin-1 地图包版本按 URL 编码传递，避免非法 HTTP 响应头。 */
export function tileVersionHeader(version) {
  const value = String(version ?? '')
  return /^[\x20-\x7e]*$/.test(value) ? value : encodeURIComponent(value)
}

/** 按请求协商结果返回 MVT。HEAD 与 GET 使用相同的响应元数据。 */
export async function sendTile(request, response, head, tile, policy) {
  const headers = request.headers
  const rangeHeader = !head && headers.range
  response.appendHeader('vary', 'Accept-Encoding')
  const encoding = chooseEncoding(headers['accept-encoding'], policy.compression, rangeHeader)
  const etag = entityTag(tile, encoding)
  response.setHeader('etag', etag)
  response.setHeader('accept-ranges', 'bytes')
  response.setHeader('cache-control', policy.cacheControl)
  response.setHeader('x-map-package-version', tileVersionHeader(tile.version))
  if (matchesEtag(headers['if-none-match'], etag)) {
    response.writeHead(304)
    return response.end()
  }
  const validRange = !headers['if-range'] || headers['if-range'] === etag
  const range = encoding === 'identity' && validRange && singleRange(rangeHeader, tile.data.length)
  if (range === UNSATISFIABLE) {
    response.setHeader('content-range', 'bytes */' + tile.data.length)
    throw new MapDataStoreError(416, 'MAP_DATA_RANGE_416', '瓦片字节范围不可用')
  }
  let body = tile.data
  if (range) {
    body = body.subarray(range.start, range.end + 1)
    response.setHeader('content-range', 'bytes ' + range.start + '-' + range.end + '/' + tile.data.length)
  } else if (encoding !== 'identity') {
    body = await compressed[encoding](body, encoding === 'br' ? BROTLI_OPTIONS : {})
    response.setHeader('content-encoding', encoding)
  }
  response.writeHead(range ? 206 : 200, {
    'content-type': 'application/vnd.mapbox-vector-tile',
    'content-length': body.length,
  })
  response.end(head ? undefined : body)
}
