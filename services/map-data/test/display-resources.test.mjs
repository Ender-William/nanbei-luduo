import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'

import { createMapDataServer } from '../server.mjs'

async function request(t) {
  const server = createMapDataServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return (route, opts) => fetch('http://127.0.0.1:' + server.address().port + route, opts)
}

test('display resources and the live catalog support content-based anonymous probes', async t => {
  const load = await request(t)
  for (const route of ['/v1/catalog', '/v1/catalog/regions', '/v1/fonts/manifest.json',
    '/v1/fonts/organic-roboto-medium.woff2', '/v1/sprite/default-light.json', '/v1/sprite/default-light.svg']) {
    const read = await load(route)
    const content = Buffer.from(await read.arrayBuffer())
    const etag = '"' + createHash('sha256').update(content).digest('hex') + '"'
    assert.equal(read.headers.get('etag'), etag, route)
    assert.doesNotMatch(read.headers.get('cache-control'), /immutable/)
    const check = await load(route, { method: 'HEAD' })
    assert.equal(check.headers.get('etag'), etag)
    assert.equal(check.headers.get('content-length'), String(content.length))
    const reuse = await load(route, { headers: { 'if-none-match': etag } })
    assert.equal(reuse.status, 304)
  }
})

test('only the matching font digest can get a long-lived immutable response', async t => {
  const load = await request(t)
  const manifest = await (await load('/v1/fonts/manifest.json')).json()
  for (const face of manifest.faces) {
    assert.match(face.sha256, /^[0-9a-f]{64}$/)
    const url = '/v1/fonts/' + face.file + '?sha256='
    const pinned = await load(url + face.sha256)
    assert.match(pinned.headers.get('cache-control'), /immutable/)
    assert.equal(pinned.headers.get('etag'), '"' + face.sha256 + '"')
    assert.equal((await load(url + '0'.repeat(64))).status, 409)
  }
})
