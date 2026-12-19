/** 同源 Demo 主机。通过已安装包的 exports 加载 SDK 和配套 Worker。 */
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sdkEntry = new URL(import.meta.resolve('nanbei-luduo-map-sdk'))
const sdkDir = new URL('./', sdkEntry)
const DEFAULT_PORT = 5199
const READ_TIMEOUT_MS = 30_000
const WRITE_TIMEOUT_MS = 15 * 60_000
const resources = new Map([
  ['/', ['index.html', 'text/html']], ['/demo.js', ['demo.js', 'text/javascript']],
  ['/demo.css', ['demo.css', 'text/css']],
])

const requestFields = [
  'accept', 'accept-encoding', 'cache-control', 'content-type', 'content-length', 'if-none-match',
  'if-modified-since', 'if-range', 'range', 'x-correlation-id',
]
const responseFields = [
  'accept-ranges', 'allow', 'cache-control', 'content-encoding', 'content-length', 'content-range',
  'content-type', 'etag', 'expires', 'last-modified', 'retry-after', 'vary', 'x-correlation-id',
  'x-map-package-version',
]

function selectHeaders(source, fields) {
  return Object.fromEntries(fields.filter(name => source[name] != null).map(name => [name, source[name]]))
}

function proxy(req, res, upstream, management = false) {
  const forward = upstream.protocol === 'https:' ? httpsRequest : httpRequest
  const headers = selectHeaders(req.headers, requestFields)
  if (management && /^Bearer .+/i.test(req.headers.authorization)) headers.authorization = req.headers.authorization
  const path = upstream.pathname.replace(/\/+$/, '') + req.url
  const out = forward(upstream, { path, method: req.method, headers }, incoming => {
    res.writeHead(incoming.statusCode, selectHeaders(incoming.headers, responseFields))
    incoming.on('error', error => res.destroy(error))
    incoming.pipe(res)
  })
  out.setTimeout(management ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
    () => out.destroy(new Error('地图服务响应超时')))
  out.on('error', () => {
    if (res.headersSent || res.destroyed) return res.destroy()
    res.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: { code: 'DEMO_UPSTREAM', message: '地图服务未启动或暂时无法访问' } }))
  })
  res.on('close', () => out.destroy())
  req.pipe(out)
}

async function serveFile(path, res, management) {
  if (path === '/favicon.ico') {
    res.writeHead(204)
    return res.end()
  }
  let file, type
  if (path === '/sdk/index.js') {
    file = sdkEntry
    type = 'text/javascript'
  } else if (/^\/sdk\/assets\/[\w-]+\.js$/.test(path)) {
    file = new URL(path.slice('/sdk/'.length), sdkDir)
    type = 'text/javascript'
  } else if (resources.has(path)) {
    const [name, mime] = resources.get(path)
    file = new URL(name, import.meta.url)
    type = mime
  }
  if (path === '/config.json') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ management }))
  }
  if (!file) { res.writeHead(404); return res.end() }
  try {
    const body = await readFile(fileURLToPath(file))
    res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end()
  }
}

function serviceOrigin(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Demo 服务地址需使用不含凭据的 HTTP(S) 地址')
  }
  if (url.search || url.hash) throw new Error('Demo 服务地址不支持查询参数或片段')
  return url
}

function validPath(path) {
  try {
    return path.split('/').every(part => {
      const name = decodeURIComponent(part)
      return name !== '.' && name !== '..' && !/[\\/\x00-\x1f]/.test(name)
    })
  } catch {
    return false
  }
}

/** 只绑定回环地址。读取服务与管理服务分开配置，缺省关闭管理入口。 */
export async function startDemo(readUrl, managerUrl = process.env.MAP_MANAGER_URL) {
  const reader = serviceOrigin(readUrl)
  const manager = managerUrl && serviceOrigin(managerUrl)
  const server = createServer((req, res) => {
    const path = req.url.split('?', 1)[0]
    if (!validPath(path)) {
      res.writeHead(400)
      return res.end()
    }
    if (path.startsWith('/v1/') || path === '/healthz' || path === '/readyz') {
      return proxy(req, res, reader)
    }
    if (manager && path.startsWith('/manage/map/')) return proxy(req, res, manager, true)
    return serveFile(path, res, Boolean(manager))
  })
  server.listen(Number(process.env.PORT ?? DEFAULT_PORT), '127.0.0.1')
  await once(server, 'listening')
  console.log('Demo http://127.0.0.1:' + server.address().port)
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await startDemo(process.env.MAP_DATA_URL || 'http://127.0.0.1:8081')
}
