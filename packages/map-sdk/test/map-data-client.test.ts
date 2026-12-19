import assert from 'node:assert/strict'
import test from 'node:test'

import { MapDataClient, MapDataError } from '../src/service/client.ts'

test('map data client exposes structured HTTP errors and request credentials', async () => {
  let request: Request | undefined
  const client = new MapDataClient('http://map.local/v1', {
    token: 'secret-token',
    fetchImpl: async (input, init) => {
      request = new Request(String(input), init)
      return new Response(JSON.stringify({
        error: {
          code: 'MAP_DATA_404',
          message: '地图包不存在',
          details: { region: 'missing' },
        },
      }), {
        status: 404,
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': 'corr-123',
        },
      })
    },
  })

  await assert.rejects(
    client.manifest('missing'),
    (error: unknown) => {
      assert.ok(error instanceof MapDataError)
      assert.equal(error.status, 404)
      assert.equal(error.code, 'MAP_DATA_404')
      assert.deepEqual(error.details, { region: 'missing' })
      assert.equal(error.correlationId, 'corr-123')
      return true
    },
  )
  assert.equal(request?.headers.get('authorization'), 'Bearer secret-token')
})

test('map data client queries the catalog by viewport and reads service status', async () => {
  const requests: Request[] = []
  const client = new MapDataClient('http://map.local/v1', async (input, init) => {
    const request = new Request(String(input), init)
    requests.push(request)
    const body = request.url.endsWith('/healthz')
      ? { service: 'map-data', status: 'ok' }
      : request.url.endsWith('/readyz')
        ? { service: 'map-data', status: 'ready' }
        : request.url.includes('/manifest')
          ? { region_code: 'FR_PACA', package_version: 'v1' }
          : { packages: [] }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  await client.catalog({ bbox: [7, 43, 8, 44], zoom: 12 })
  await client.catalog({ headers: { 'x-legacy-call': 'yes' } })
  await client.manifest('FR_PACA')
  await client.health()
  await client.ready()

  assert.match(requests[0].url, /\/catalog\?bbox=7%2C43%2C8%2C44&z=12$/)
  assert.equal(requests[1].url, 'http://map.local/v1/catalog')
  assert.equal(requests[1].headers.get('x-legacy-call'), 'yes')
  assert.equal(requests[2].url, 'http://map.local/v1/packages/FR_PACA/manifest')
  assert.equal(requests[3].url, 'http://map.local/healthz')
  assert.equal(requests[4].url, 'http://map.local/readyz')
})

test('map data client reads package capabilities and layer descriptors', async () => {
  const requests: string[] = []
  const client = new MapDataClient('http://map.local/v1', async (input) => {
    const url = String(input)
    requests.push(url)
    const body = url.endsWith('/capabilities')
      ? {
        style_profiles: ['default', 'outdoors', 'hiking'],
        vector_layers: ['base', 'hiking_routes'],
        terrain: { enabled: false },
      }
      : {
        layers: [{
          id: 'hiking_routes',
          label: '徒步路线',
          source: 'mvt',
          required_properties: ['route'],
        }],
      }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const capabilities = await client.capabilities('FR_PACA')
  const layers = await client.layers('FR_PACA')

  assert.deepEqual(capabilities.style_profiles, [
    'default', 'outdoors', 'hiking',
  ])
  assert.deepEqual(layers.layers[0].required_properties, ['route'])
  assert.deepEqual(requests, [
    'http://map.local/v1/packages/FR_PACA/capabilities',
    'http://map.local/v1/packages/FR_PACA/layers',
  ])
})

test('feature queries expose package and tile metadata', async () => {
  const client = new MapDataClient('http://map.local/v1', async () => new Response(
    JSON.stringify({
      provider: 'local',
      region_code: 'MC',
      package_version: 'mc-1',
      style: 'default-light',
      tile: { z: 12, x: 2133, y: 1495 },
      query: { lon: 7.42, lat: 43.73, tolerance: 8 },
      feature: { layer: 'place', properties: { name: 'Monaco' } },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ))

  const result = await client.feature({ lon: 7.42, lat: 43.73, z: 12 })
  assert.equal(result.region_code, 'MC')
  assert.deepEqual(result.tile, { z: 12, x: 2133, y: 1495 })
  assert.equal(result.feature?.properties?.name, 'Monaco')
})

test('map options preserve default headers for VectorMap consumers', () => {
  const client = new MapDataClient('/v1', {
    headers: { 'x-tenant': 'demo' },
  })
  const options = client.mapOptions()
  assert.equal(new Headers(options.headers).get('x-tenant'), 'demo')
  assert.equal(options.baseUrl, '/v1')
})

test('read methods accept abort signals for host-controlled cancellation', async () => {
  const controller = new AbortController()
  let request: Request | undefined
  const client = new MapDataClient('http://map.local/v1', async (input, init) => {
    request = new Request(String(input), init)
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  await client.search({ q: 'Monaco' }, { signal: controller.signal })
  assert.equal(request?.signal.aborted, false)
  controller.abort()
  assert.equal(controller.signal.aborted, true)
})

test('JSON requests preserve Headers instances supplied by the host', async () => {
  let request: Request | undefined
  const client = new MapDataClient('http://map.local/v1', async (input, init) => {
    request = new Request(String(input), init)
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  const headers = new Headers({ 'x-tenant': 'demo' })
  await client.search({ q: 'Monaco' }, { headers })
  assert.equal(request?.headers.get('x-tenant'), 'demo')
  assert.equal(request?.headers.get('content-type'), 'application/json')
})
