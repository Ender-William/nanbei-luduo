/** 服务启动时解析传输配置，按请求路径决定浏览器可用的方法。 */
const DEFAULT_CACHE_SECONDS = 300
const MAX_CACHE_SECONDS = 365 * 24 * 60 * 60
const COMPRESSIONS = new Set(['auto', 'br', 'gzip', 'identity'])
const HEADER_NAME = /^[!#$%&'*+.^_\x60|~0-9a-z-]+$/i
const REQUEST_HEADERS = [
  'Authorization', 'Content-Type', 'If-None-Match', 'If-Range', 'Range', 'X-Correlation-ID',
]
const EXPOSE_HEADERS = [
  'Accept-Ranges', 'Content-Range', 'ETag', 'X-Correlation-ID', 'X-Map-Package-Version',
].join(', ')

function entries(value) {
  return String(value ?? '').split(',').map(item => item.trim()).filter(Boolean)
}

/** 将环境变量与进程内选项合并，拒绝不能按原意执行的配置。 */
export function readHttpPolicy(options) {
  const env = process.env
  const origins = new Set(entries(options.corsOrigin ?? env.MAP_DATA_CORS_ORIGIN))
  const extra = entries(options.corsHeaders ?? env.MAP_DATA_CORS_HEADERS)
  if (!extra.every(name => HEADER_NAME.test(name))) throw new Error('MAP_DATA_CORS_HEADERS 不合法')
  const compression = options.compression ?? env.MAP_DATA_COMPRESSION ?? 'auto'
  if (!COMPRESSIONS.has(compression)) throw new Error('MAP_DATA_COMPRESSION 不合法')
  const seconds = Number(options.tileCacheSeconds ?? env.MAP_DATA_TILE_CACHE_SECONDS ?? DEFAULT_CACHE_SECONDS)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_CACHE_SECONDS) {
    throw new Error('MAP_DATA_TILE_CACHE_SECONDS 不合法')
  }
  return {
    origins, compression, headers: [...new Set([...REQUEST_HEADERS, ...extra])].join(', '),
    cacheControl: seconds ? 'public, max-age=' + seconds + ', must-revalidate' : 'no-store',
  }
}

/** 动态来源的响应始终按 Origin 分变，避免缓存复用无跨域头的响应。 */
export function applyCors(response, origin, policy) {
  const { origins } = policy
  if (!origins.size) return
  const wildcard = origins.has('*')
  if (!wildcard) response.setHeader('vary', 'Origin')
  if (!wildcard && (!origin || !origins.has(origin))) return
  response.setHeader('access-control-allow-origin', wildcard ? '*' : origin)
  response.setHeader('access-control-expose-headers', EXPOSE_HEADERS)
}

/** 仅查询路由接受 POST，方法列表也用于 405 的 Allow。 */
export function allowedMethods(spatialQuery) {
  return spatialQuery ? 'GET, HEAD, POST, OPTIONS' : 'GET, HEAD, OPTIONS'
}

/** 对 GET/HEAD 用弱匹配比较标签，支持浏览器发来的多个候选值。 */
export function matchesEtag(header, etag) {
  if (!header) return false
  const entries = String(header).match(/(?:W\/)?"[^"]*"|\*/g) ?? []
  return entries.some(item => item === '*' || item.replace(/^W\//, '') === etag)
}
