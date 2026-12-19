import assert from 'node:assert/strict'
import test from 'node:test'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'

import { createMapDataServer } from '../server.mjs'

async function withServer(run) {
  const server = createMapDataServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
  }
}

test('health endpoint declares a vector-only map data service', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/healthz`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('x-correlation-id') ?? '', /^[0-9a-f-]{36}$/)
    const body = await response.json()
    assert.equal(body.service, 'map-data')
    assert.equal(body.render_mode, 'browser')
    assert.equal(body.vector_only, true)
    assert.equal(response.headers.get('vary'), null)
  })
})

test('map data errors preserve a safe caller correlation id', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/missing`, {
      headers: { 'x-correlation-id': 'request-42' },
    })
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('x-correlation-id'), 'request-42')
  })
})

test('CORS is opt-in and supports browser preflight requests', async () => {
  const server = createMapDataServer({ corsOrigin: 'http://demo.local' })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const allowed = await fetch(`http://127.0.0.1:${address.port}/v1/catalog`, {
      headers: { Origin: 'http://demo.local' },
    })
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://demo.local')
    assert.match(allowed.headers.get('access-control-expose-headers') ?? '', /X-Correlation-ID/)
    assert.equal(allowed.headers.get('vary'), 'Origin')

    const tile = await fetch(
      `http://127.0.0.1:${address.port}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`,
      { headers: { Origin: 'http://demo.local' } },
    )
    assert.match(tile.headers.get('vary') ?? '', /Origin/)
    assert.match(tile.headers.get('vary') ?? '', /Accept-Encoding/)

    const preflight = await fetch(`http://127.0.0.1:${address.port}/v1/catalog`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://demo.local',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      },
    })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /OPTIONS/)
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/)

    const denied = await fetch(`http://127.0.0.1:${address.port}/v1/catalog`, {
      headers: { Origin: 'http://other.local' },
    })
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
  }
})

test('readiness endpoint reports data dependencies without exposing local paths', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/readyz`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.service, 'map-data')
    assert.equal(body.status, 'ready')
    assert.deepEqual(body.checks, { catalog: 'ok' })
    assert.equal(Object.keys(body).some((key) => key.includes('root')), false)
  })
})

test('readiness endpoint returns a service error when the store cannot inspect data', async () => {
  const server = createMapDataServer({
    store: {
      readiness() {
        throw new Error('catalog unavailable')
      },
      close() {},
    },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/readyz`)
    assert.equal(response.status, 503)
    assert.equal((await response.json()).error.code, 'MAP_DATA_READY_503')
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
  }
})

test('fixture manifest is available', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/manifest`,
    )
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.region_code, 'fixture-region')
    assert.equal(body.format, 'mvt')
    assert.equal(
      body.tile_path,
      '/v1/packages/fixture-region/tiles/default-light/{z}/{x}/{y}.mvt',
    )
  })
})

test('fixture capabilities are available for SDK feature negotiation', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/capabilities`,
    )
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      style_profiles: ['default', 'vehicle', 'outdoors'],
      vector_layers: ['base'],
      terrain: { enabled: false },
    })
  })
})

test('fixture layers are available for map mode negotiation', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/layers`,
    )
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      layers: [{
        id: 'base',
        label: '基础底图',
        source: 'mvt',
        required_properties: [],
      }],
    })
  })
})

test('terrain requests report capability absence instead of returning map tiles', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/terrain/3/2/1.dem`,
    )
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'MAP_DATA_TERRAIN_404')
  })
})

test('fixture tiles are MVT and never raster images', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`,
    )
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /vector-tile/)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const tile = new VectorTile(new PbfReader(bytes))
    assert.equal(tile.layers.fixture.name, 'fixture')
    assert.equal(tile.layers.fixture.length, 3)
  })
})

test('raster-looking map tile routes are rejected', async () => {
  await withServer(async (base) => {
    for (const extension of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
      const response = await fetch(
        `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.${extension}`,
      )
      assert.equal(response.status, 404)
      assert.ok(!String(response.headers.get('content-type')).startsWith(
        'image/',
      ))
    }
  })
})

test('local text search returns fixture places without provider access', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/search?q=北京`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.provider, 'local')
    assert.equal(body.results[0].name, '北京')
  })
})

test('invalid tile coordinates return a clear 400', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/tiles/default-light/1/2/0.mvt`,
    )
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.code, 'MAP_DATA_400')
  })
})

test('stale package versions return a clear 409', async () => {
  await withServer(async (base) => {
    const url =
      `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`
    const current = await fetch(`${url}?v=fixture-1`)
    assert.equal(current.status, 200)

    const stale = await fetch(`${url}?v=fixture-0`)
    assert.equal(stale.status, 409)
    const body = await stale.json()
    assert.equal(body.error.code, 'MAP_DATA_VERSION_409')
  })
})

test('tile requests support HEAD and conditional 304 caching', async () => {
  await withServer(async (base) => {
    const url = `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`
    const first = await fetch(url)
    const etag = first.headers.get('etag')
    assert.ok(etag)

    const head = await fetch(url, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'application/vnd.mapbox-vector-tile')
    assert.equal((await head.arrayBuffer()).byteLength, 0)

    const cached = await fetch(url, {
      headers: { 'If-None-Match': etag },
    })
    assert.equal(cached.status, 304)
  })
})

test('tile responses negotiate gzip for weak-network transfer', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`,
      { headers: { 'Accept-Encoding': 'gzip' } },
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), 'gzip')
    const bytes = new Uint8Array(await response.arrayBuffer())
    const tile = new VectorTile(new PbfReader(bytes))
    assert.equal(tile.layers.fixture.length, 3)
  })
})

test('identity tile responses omit content-encoding instead of sending undefined', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`,
      { headers: { 'Accept-Encoding': 'identity' } },
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), null)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const tile = new VectorTile(new PbfReader(bytes))
    assert.equal(tile.layers.fixture.length, 3)
  })
})

test('sprite metadata exposes the 15 POI icons and aerodrome symbol', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/sprite/default-light.json`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.width, 512)
    assert.equal(body.height, 512)
    assert.equal(body.icons.length, 16)
    assert.deepEqual(
      body.icons.map((icon) => icon.id),
      [
        'hospital', 'pharmacy', 'transport', 'fuel', 'parking',
        'police', 'water', 'toilet', 'post', 'tourism', 'eat',
        'hotel', 'bank', 'atm', 'shopping', 'aerodrome',
      ],
    )
  })
})

test('sprite SVG is served as an icon resource, not a map image', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/sprite/default-light.svg`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /image\/svg\+xml/)
    const body = await response.text()
    assert.match(body, /^<svg /)
    assert.match(body, /id="hospital"/)
    assert.match(body, /id="aerodrome"/)
    assert.match(body, /id="shopping"/)
    assert.ok(!body.includes('map-tile'))
  })
})

test('unknown sprite styles return a clear 404', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/sprite/unknown.svg`)
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.error.code, 'MAP_DATA_SPRITE_404')
  })
})

test('font manifest advertises Organic Maps-compatible WOFF2 faces', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/fonts/manifest.json`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.family, 'Pseudos Map Sans')
    assert.equal(body.version, 'organic-roboto-droid-v1')
    assert.equal(body.license, 'Apache-2.0')
    assert.equal(body.faces.length, 2)
    assert.deepEqual(
      body.faces.map(({ file, weight }) => [file, weight]),
      [
        ['organic-roboto-medium.woff2', 500],
        ['organic-droidsans-fallback.woff2', 400],
      ],
    )
    assert.ok(body.faces.every((face) => face.unicode_range))
  })
})

test('font endpoint serves both Organic Maps fonts as WOFF2', async () => {
  await withServer(async (base) => {
    for (const file of [
      'organic-roboto-medium.woff2',
      'organic-droidsans-fallback.woff2',
    ]) {
      const response = await fetch(`${base}/v1/fonts/${file}`)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /font\/woff2/)
      const bytes = new Uint8Array(await response.arrayBuffer())
      assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), 'wOF2')
    }
  })
})

test('legacy Noto font asset routes remain readable', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/fonts/noto-sans-latin-600.woff2`,
    )
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /font\/woff2/)
  })
})

test('unknown font assets return a clear 404', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/v1/fonts/missing.woff2`)
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.error.code, 'MAP_DATA_FONT_404')
  })
})

test('feature-at returns the local point feature from an installed tile', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/feature`
      + '?style=default-light&z=0&lon=0&lat=0',
    )
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.region_code, 'fixture-region')
    assert.equal(body.package_version, 'fixture-1')
    assert.deepEqual(body.tile, { z: 0, x: 0, y: 0 })
    assert.equal(body.feature.layer, 'fixture')
    assert.equal(body.feature.properties.kind, 'poi')
  })
})

test('feature-at returns null outside rendered features', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/feature`
      + '?style=default-light&z=0&lon=-179&lat=84&tolerance=0',
    )
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.feature, null)
  })
})

test('feature-at rejects invalid coordinates with a clear 400', async () => {
  await withServer(async (base) => {
    const response = await fetch(
      `${base}/v1/feature`
      + '?style=default-light&z=0&lon=999&lat=0',
    )
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.code, 'MAP_DATA_400')
  })
})
