import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createMapDataServer } from '../server.mjs'

test('POST search and feature use JSON on the regional read service', async t => {
  const server = createMapDataServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  const post = (path, body) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const search = await post('/v1/search', { q: '北京' })
  assert.equal(search.status, 200)
  assert.equal((await search.json()).results[0].name, '北京')
  const hit = await post('/v1/feature', { lon: 0, lat: 0, z: 0 })
  assert.equal(hit.status, 200)
  assert.equal((await hit.json()).region_code, 'fixture-region')
  assert.equal((await post('/v1/search', [])).status, 400)
  assert.equal((await post('/v1/search', { q: 'a'.repeat(20_000) })).status, 413)
})
