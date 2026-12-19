/** 验证宿主的凭据、取消信号、反向代理和错误契约。 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { terrainTileUrl } from '../src/core/terrain.ts'
import { MapDataClient, MapDataError } from '../src/service/client.ts'

const base = 'https://host.test/maps/v1'
const tile = { z: 4, x: 3, y: 5 }
const template = '/v1/packages/MC/terrain/{z}/{x}/{y}.dem'

test('catalog preserves an explicit request when the query object is empty', async () => {
  const requests: Request[] = []
  const controller = new AbortController()
  const client = new MapDataClient(base, {
    token: 'fallback', headers: { Authorization: 'Custom auth', 'X-Tenant': 'demo' },
    fetchImpl: async (url, init) => {
      requests.push(new Request(url, init))
      return Response.json({ packages: [] })
    },
  })
  await client.catalog({}, { headers: { authorization: 'Per request' }, signal: controller.signal })
  await client.catalog({ headers: { 'x-tenant': 'later' } })
  assert.equal(requests[0].headers.get('Authorization'), 'Per request')
  assert.equal(requests[0].headers.get('X-Tenant'), 'demo')
  assert.equal(requests[1].headers.get('Authorization'), 'Custom auth')
  assert.equal(requests[1].headers.get('X-Tenant'), 'later')
  controller.abort()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].signal.aborted, false)
})

test('pre-aborted requests do not start a host fetch and retain the cancellation reason', async () => {
  const controller = new AbortController()
  const reason = new DOMException('Unmounted', 'AbortError')
  controller.abort(reason)
  let calls = 0
  const client = new MapDataClient(base, async () => {
    calls += 1
    return Response.json({ packages: [] })
  })
  await assert.rejects(client.catalog({ signal: controller.signal }), err => err === reason)
  assert.equal(calls, 0)
})

test('network errors are structured while an AbortError remains identifiable', async () => {
  const client = new MapDataClient(base, async () => { throw new TypeError('offline') })
  await assert.rejects(client.health(), error => error instanceof MapDataError
    && error.code === 'MAP_DATA_NETWORK' && error.status === 0)
  const aborted = new DOMException('Cancelled', 'AbortError')
  const cancelling = new MapDataClient(base, async () => { throw aborted })
  await assert.rejects(cancelling.ready(), error => error === aborted)
})

test('invalid JSON and unexpected successful envelopes are diagnosed before the renderer', async () => {
  for (const [body, call] of [
    ['<html>login</html>', (client: MapDataClient) => client.catalog()],
    ['{"packages":[{}]}', (client: MapDataClient) => client.catalog()],
    ['{"results":null}', (client: MapDataClient) => client.search({ q: 'x' })],
    ['{"feature":1}', (client: MapDataClient) => client.feature({ lon: 1, lat: 2, z: 3 })],
    ['{}', (client: MapDataClient) => client.ready()],
    ['null', (client: MapDataClient) => client.manifest('A')],
  ] as const) {
    const client = new MapDataClient(base, async () => new Response(body, {
      headers: { 'x-correlation-id': 'trace' },
    }))
    await assert.rejects(call(client), error => error instanceof MapDataError
      && error.status === 200 && error.code === 'MAP_DATA_INVALID_RESPONSE'
      && error.correlationId === 'trace' && !error.message.includes('login'))
  }
})

test('proxy prefixes are preserved on probes, default and templated DEM URLs', async () => {
  const urls: string[] = []
  const client = new MapDataClient(base + '/', async value => {
    urls.push(String(value))
    return Response.json({ service: 'map-data', status: 'ready' })
  })
  await client.ready()
  assert.deepEqual(urls, ['https://host.test/maps/readyz'])
  for (const prefix of [base, '/maps/v1', '/v1']) {
    const expected = prefix + '/packages/MC/terrain/4/3/5.dem?v=A%20B'
    assert.equal(terrainTileUrl(prefix, 'MC', tile, 'float32', 'A B', template), expected)
    assert.equal(terrainTileUrl(prefix, 'MC', tile, 'float32', 'A B'), expected)
  }
})

test('a package cannot redirect terrain requests to another host or package', () => {
  for (const path of ['https://other.test' + template, '//other.test' + template,
    template.replace('MC', 'FR'), '/v1/../other/{x}', template + '?next=1']) {
    assert.throws(() => terrainTileUrl(base, 'MC', tile, 'float32', 'v', path), /terrain|地形/)
  }
})
