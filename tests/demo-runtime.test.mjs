/** 在本机的真实 npm 安装包上验证 Demo 代理和一键预览命令。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { startDemo } from '../apps/demo/server.mjs'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const built = new URL('packages/map-sdk/dist/', root)
const installed = new URL('apps/demo/node_modules/nanbei-luduo-map-sdk/dist/', root)

test('demo consumes the latest built package and matching workers', () => {
  const files = ['index.js', ...readdirSync(new URL('assets/', built)).map(name => 'assets/' + name)]
  for (const path of files) {
    const actual = readFileSync(new URL(path, installed))
    assert.ok(actual.equals(readFileSync(new URL(path, built))), 'stale SDK in Demo: ' + path)
  }
})

async function preview(t) {
  const child = spawn(process.execPath, ['tools/preview.mjs', '--fixture'], {
    cwd: fileURLToPath(root),
    env: { ...process.env, PORT: '0', MAP_MANAGER_URL: '', MAP_DATA_URL: '', MAP_DATA_ROOT: '' },
    windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, 'exit')
    child.kill()
    await exit
  })
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    const found = /Demo (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
    if (found) return found[1]
  }
  throw new Error('预览进程未启动')
}

test('one-command preview proxies probes, catalog and search without a manager',
  { timeout: 15_000 }, async t => {
    const base = await preview(t)
    const get = async path => {
      const response = await fetch(base + path)
      assert.ok(response.ok, path)
      return response.json()
    }
    assert.equal((await get('/config.json')).management, false)
    assert.equal((await get('/healthz')).service, 'map-data')
    assert.equal((await get('/readyz')).status, 'ready')
    assert.equal((await get('/v1/catalog')).packages[0].region_code, 'fixture-region')
    assert.equal((await get('/v1/search?q=北京')).results[0].name, '北京')
    assert.equal((await fetch(base + '/manage/map/vector-packages')).status, 404)
    assert.equal((await fetch(base + '/sdk/package.json')).status, 404)
  })

async function proxyTarget(t, prefix = '') {
  const calls = []
  const upstream = createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    calls.push({ url: req.url, headers: req.headers, body: Buffer.concat(parts).toString() })
    res.writeHead(206, {
      'Content-Type': 'text/plain', 'Content-Range': 'bytes 0-2/5', 'Set-Cookie': 'private=upstream',
      'X-Map-Package-Version': 'A', 'X-Correlation-ID': 'abc', 'Cache-Control': 'no-cache', ETag: '"abc"',
    })
    res.end('abc')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const base = 'http://127.0.0.1:' + upstream.address().port
  const previous = process.env.PORT
  try {
    process.env.PORT = '0'
    const demo = await startDemo(base + prefix, base + '/admin/')
    t.after(() => demo.close())
    return { url: 'http://127.0.0.1:' + demo.address().port, calls }
  } finally {
    if (previous == null) delete process.env.PORT
    else process.env.PORT = previous
  }
}

test('the Demo only relays map request metadata and keeps site credentials local', async t => {
  const { url, calls } = await proxyTarget(t)
  const response = await fetch(url + '/v1/catalog', { headers: {
    Cookie: 'site=local', Authorization: 'Bearer demo-only', 'X-Private': 'test', Referer: url + '/local',
    Range: 'bytes=0-2', 'If-Range': '"abc"', 'X-Correlation-ID': 'request',
  } })
  assert.equal(response.status, 206)
  assert.equal(await response.text(), 'abc')
  const headers = calls[0].headers
  for (const name of ['authorization', 'cookie', 'x-private', 'referer']) assert.equal(headers[name], undefined, name)
  assert.equal(headers.range, 'bytes=0-2')
  assert.equal(headers['if-range'], '"abc"')
  assert.equal(headers['x-correlation-id'], 'request')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(response.headers.get('x-map-package-version'), 'A')
  assert.equal(response.headers.get('content-range'), 'bytes 0-2/5')
  assert.equal(response.headers.get('etag'), '"abc"')
  assert.equal(response.headers.get('cache-control'), 'no-cache')
})

test('the Demo respects distinct service prefixes and sends Bearer tokens only to management', async t => {
  const { url, calls } = await proxyTarget(t, '/maps')
  const query = '/v1/search?q=Nice%20%26%20Monaco'
  await (await fetch(url + query)).text()
  assert.equal(calls[0].url, '/maps' + query)
  const upload = '/manage/map/vector-packages'
  await (await fetch(url + upload, { method: 'POST', body: 'body',
    headers: { 'Content-Type': 'application/zip', Authorization: 'Bearer test', Cookie: 'site=local' },
  })).text()
  assert.equal(calls[1].url, '/admin' + upload)
  assert.equal(calls[1].body, 'body')
  assert.equal(calls[1].headers.cookie, undefined)
  assert.equal(calls[1].headers.authorization, 'Bearer test')
  assert.equal(calls[1].headers['content-type'], 'application/zip')
  await (await fetch(url + '/healthz')).text()
  assert.equal(calls[2].url, '/maps/healthz')
})
