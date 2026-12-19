/** 通过 HTTP 验证跨域查询、缓存协商、条件请求和分段读取。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'

import { createMapDataServer } from '../server.mjs'

const origin = 'http://app.test'
const tile = '/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt'

async function open(t, options = {}) {
  const server = createMapDataServer({ corsOrigin: origin, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (path, headers = {}, method = 'GET') => fetch(
    'http://127.0.0.1:' + server.address().port + path, { headers, method },
  )
}

test('CORS advertises JSON POST only on the two query routes and allows configured headers', async t => {
  const request = await open(t, { corsHeaders: 'X-Tenant, X-Client' })
  const headers = { origin, 'access-control-request-method': 'POST',
    'access-control-request-headers': 'Content-Type, X-Tenant' }
  for (const route of ['/v1/search', '/v1/feature']) {
    const result = await request(route, headers, 'OPTIONS')
    assert.equal(result.status, 204)
    assert.match(result.headers.get('access-control-allow-methods'), /\bPOST\b/)
    assert.match(result.headers.get('access-control-allow-headers'), /X-Tenant/i)
  }
  const catalog = await request('/v1/catalog', headers, 'OPTIONS')
  assert.doesNotMatch(catalog.headers.get('access-control-allow-methods'), /\bPOST\b/)
  const blocked = await request(tile, { ...headers, origin: 'http://blocked.test' }, 'OPTIONS')
  assert.equal(blocked.headers.get('access-control-allow-origin'), null)
})

test('cache responses vary by Origin even on requests without an allowed origin', async t => {
  const request = await open(t)
  for (const headers of [{}, { origin: 'http://blocked.test' }, { origin }]) {
    const result = await request(tile, headers)
    assert.match(result.headers.get('vary'), /Origin/)
    assert.match(result.headers.get('vary'), /Accept-Encoding/)
    assert.equal(result.headers.get('x-map-package-version'), 'fixture-1')
  }
})

test('encoding quality, wildcards, zero weights and identity are respected', async t => {
  const request = await open(t)
  for (const [value, expected] of [
    ['br;q=0, gzip', 'gzip'], ['BR, Gzip;q=0.3', 'br'], ['br;q=0.2,gzip;q=0.9', 'gzip'],
    ['br;q=0, gzip;q=0', null], ['gzip;q=0.5,identity', null], ['x-gzip-other', null],
    ['*;q=1,br;q=0', 'gzip'],
  ]) {
    const result = await request(tile, { 'accept-encoding': value })
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('content-encoding'), expected, value)
    assert.ok((await result.arrayBuffer()).byteLength > 0)
  }
  const none = await request(tile, { 'accept-encoding': 'identity;q=0, *;q=0' })
  assert.equal(none.status, 406)
})

test('compressed variants have independent validators and support weak lists and wildcards', async t => {
  const request = await open(t)
  const identity = { 'accept-encoding': 'identity' }
  const etag = (await request(tile, identity)).headers.get('etag')
  const compressed = await request(tile, { 'accept-encoding': 'gzip', 'if-none-match': etag })
  assert.equal(compressed.status, 200)
  assert.notEqual(compressed.headers.get('etag'), etag)
  for (const value of ['*', '"other", W/' + etag]) {
    const cached = await request(tile, { ...identity, origin, 'if-none-match': value })
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.get('etag'), etag)
    assert.equal(cached.headers.get('x-map-package-version'), 'fixture-1')
    assert.match(cached.headers.get('vary'), /Origin/)
    assert.equal((await cached.arrayBuffer()).byteLength, 0)
  }
})

test('single range support includes suffixes, unsatisfiable requests and If-Range', async t => {
  const request = await open(t)
  const headers = { 'accept-encoding': 'identity' }
  const entire = await request(tile, headers)
  const etag = entire.headers.get('etag')
  const bytes = new Uint8Array(await entire.arrayBuffer())
  for (const range of ['bytes=9999999-', 'bytes=-0', 'bytes=7-3']) {
    const result = await request(tile, { ...headers, range })
    assert.equal(result.status, 416)
    assert.equal(result.headers.get('content-range'), 'bytes */' + bytes.length)
  }
  const suffix = await request(tile, { ...headers, range: 'bytes=-5', 'if-range': etag })
  assert.equal(suffix.status, 206)
  assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), bytes.slice(-5))
  const stale = await request(tile, { ...headers, range: 'bytes=0-4', 'if-range': '"older"' })
  assert.equal(stale.status, 200)
  assert.deepEqual(new Uint8Array(await stale.arrayBuffer()), bytes)
})

test('operators can disable compression and shared tile caching', async t => {
  const request = await open(t, { compression: 'identity', tileCacheSeconds: 0 })
  const result = await request(tile, { 'accept-encoding': 'gzip' })
  assert.equal(result.headers.get('content-encoding'), null)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.throws(() => createMapDataServer({ compression: 'zip' }), /COMPRESSION/)
  assert.throws(() => createMapDataServer({ tileCacheSeconds: -1 }), /CACHE/)
  assert.throws(() => createMapDataServer({ corsHeaders: 'ok,bad\nheader' }), /CORS_HEADERS/)
})
