/** Local same-origin demo host. The SDK is resolved through its package exports. */
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const sdkEntry = new URL(import.meta.resolve('nanbei-luduo-map-sdk'))
const sdkDir = new URL('./', sdkEntry)
const readOrigin = process.env.MAP_DATA_URL ?? 'http://127.0.0.1:8081'
const managerOrigin = process.env.MAP_MANAGER_URL
const resources = new Map([
  ['/', ['index.html', 'text/html']], ['/demo.js', ['demo.js', 'text/javascript']],
  ['/demo.css', ['demo.css', 'text/css']],
])

function proxy(req, res, origin) {
  const upstream = new URL(origin)
  const forward = upstream.protocol === 'https:' ? httpsRequest : httpRequest
  const headers = { ...req.headers, host: upstream.host }
  const out = forward(upstream, { path: req.url, method: req.method, headers }, incoming => {
    res.writeHead(incoming.statusCode, incoming.headers)
    incoming.pipe(res)
  })
  out.on('error', () => {
    if (!res.headersSent) res.writeHead(502)
    res.end('地图服务未启动')
  })
  res.on('close', () => out.destroy())
  req.pipe(out)
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  if (path.startsWith('/v1/')) return proxy(req, res, readOrigin)
  if (managerOrigin && path.startsWith('/manage/')) return proxy(req, res, managerOrigin)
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
    return res.end(JSON.stringify({ management: Boolean(managerOrigin) }))
  }
  if (!file) { res.writeHead(404); return res.end() }
  try {
    const body = await readFile(fileURLToPath(file))
    res.writeHead(200, { 'content-type': type + '; charset=utf-8' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end()
  }
})
const port = Number(process.env.PORT ?? 5199)
server.listen(port, '127.0.0.1', () => console.log('Demo http://127.0.0.1:' + port))
