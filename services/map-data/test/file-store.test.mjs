import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'

import { buildFixtureTile } from '../fixture.mjs'
import { createMapDataServer } from '../server.mjs'
import { writeSearchDatabase } from '../tools/search-index-db.mjs'

const MANIFEST = {
  format: 'mvt',
  region_code: 'test-region',
  region_name: '测试区域',
  parent_code: null,
  level: 'country',
  bbox: [100, 20, 110, 30],
  package_version: '2026.10.20-1',
  style_profile: 'default-light',
  style_version: '2026.10.20-1',
  min_zoom: 0,
  max_zoom: 14,
  tile_path: '/v1/packages/test-region/tiles/default-light/{z}/{x}/{y}.mvt',
  search_index_version: '2026.10.20-1',
  attribution: 'Map data © OpenStreetMap contributors',
}

async function withPackage(run) {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-map-data-'))
  const packageDir = join(root, 'test-region')
  await mkdir(join(packageDir, 'tiles', '0', '0'), { recursive: true })
  await writeFile(join(packageDir, 'manifest.json'), JSON.stringify(MANIFEST))
  await writeFile(join(packageDir, 'tiles', '0', '0', '0.mvt'), buildFixtureTile())
  await writeFile(join(packageDir, 'search.json'), JSON.stringify({
    index_version: '2026.10.20-1',
    places: [{
      id: 'poi-1',
      name: '测试公园',
      aliases: ['Test Park'],
      category: 'tourism',
      address: '测试路 1 号',
      lon: 104,
      lat: 25,
    }],
  }))
  const server = createMapDataServer({ dataRoot: root })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
    await rm(root, { recursive: true, force: true })
  }
}

test('file store serves a mounted package without fixture fallback', async () => {
  await withPackage(async (base) => {
    const catalog = await fetch(`${base}/v1/catalog`)
    assert.equal(catalog.status, 200)
    const catalogBody = await catalog.json()
    assert.equal(catalogBody.packages.length, 1)
    assert.equal(catalogBody.packages[0].region_code, 'test-region')
    assert.deepEqual(catalogBody.packages[0].style_profiles, [
      'default', 'vehicle', 'outdoors',
    ])
    assert.deepEqual(catalogBody.packages[0].vector_layers, ['base'])
    assert.deepEqual(catalogBody.packages[0].terrain, { enabled: false })

    const manifest = await fetch(`${base}/v1/packages/test-region/manifest`)
    assert.equal(manifest.status, 200)
    assert.equal((await manifest.json()).package_version, '2026.10.20-1')

    const capabilities = await fetch(
      `${base}/v1/packages/test-region/capabilities`,
    )
    assert.equal(capabilities.status, 200)
    assert.deepEqual(await capabilities.json(), {
      style_profiles: ['default', 'vehicle', 'outdoors'],
      vector_layers: ['base'],
      terrain: { enabled: false },
    })

    const layers = await fetch(`${base}/v1/packages/test-region/layers`)
    assert.equal(layers.status, 200)
    assert.deepEqual(await layers.json(), {
      layers: [{
        id: 'base',
        label: '基础底图',
        source: 'mvt',
        required_properties: [],
      }],
    })

    const tile = await fetch(
      `${base}/v1/packages/test-region/tiles/default-light/0/0/0.mvt`,
      { headers: { 'Accept-Encoding': 'identity' } },
    )
    assert.equal(tile.status, 200)
    assert.match(tile.headers.get('content-type'), /vector-tile/)
    const decoded = new VectorTile(new PbfReader(
      new Uint8Array(await tile.arrayBuffer()),
    ))
    assert.equal(decoded.layers.fixture.length, 3)

    const search = await fetch(
      `${base}/v1/search?q=测试`,
    )
    assert.equal(search.status, 200)
    const searchBody = await search.json()
    assert.equal(searchBody.provider, 'local')
    assert.equal(searchBody.scope, 'all')
    assert.equal(searchBody.results[0].name, '测试公园')
  })
})

test('global search aggregates packages and keeps region metadata', async () => {
  await withPackage(async (base) => {
    const response = await fetch(
      `${base}/v1/search?q=测试&limit=1`,
    )
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.scope, 'all')
    assert.equal(body.results.length, 1)
    assert.equal(body.results[0].name, '测试公园')
    assert.equal(body.results[0].region_code, 'test-region')
    assert.equal(body.results[0].region_name, '测试区域')
  })
})

test('file store serves a SQLite FTS5 package without search.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-map-sqlite-'))
  const packageDir = join(root, 'test-region')
  await mkdir(join(packageDir, 'tiles', '0', '0'), { recursive: true })
  await writeFile(join(packageDir, 'manifest.json'), JSON.stringify({
    ...MANIFEST,
    search_format: 'sqlite-fts5',
  }))
  await writeFile(join(packageDir, 'tiles', '0', '0', '0.mvt'), buildFixtureTile())
  writeSearchDatabase(join(packageDir, 'search.sqlite'), {
    regionCode: 'test-region',
    packageVersion: MANIFEST.package_version,
    indexVersion: MANIFEST.search_index_version,
    places: [{
      id: 'poi-1',
      name: '测试公园',
      aliases: ['Test Park'],
      category: 'tourism',
      address: '测试路 1 号',
      lon: 104,
      lat: 25,
      layer: 'poi',
      source_class: 'park',
      rank: 0,
    }],
  })
  const server = createMapDataServer({ dataRoot: root })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const base = `http://127.0.0.1:${address.port}`
    const response = await fetch(`${base}/v1/search?q=测试`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.index_version, 'global')
    assert.equal(body.results[0].name, '测试公园')
    assert.equal(body.results[0]._rowid, undefined)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
    await rm(root, { recursive: true, force: true })
  }
})

test('search filters by bbox and adds distance sorting', async () => {
  await withPackage(async (base) => {
    const inside = await (await fetch(
      `${base}/v1/search?q=测试`
      + '&bbox=100,20,105,26&lon=104&lat=26&sort=distance',
    )).json()
    assert.equal(inside.results.length, 1)
    assert.ok(inside.results[0].distance_km > 100)
    assert.ok(inside.results[0].distance_km < 120)

    const outside = await (await fetch(
      `${base}/v1/search?q=测试&bbox=0,0,1,1`,
    )).json()
    assert.equal(outside.results.length, 0)
  })
})

test('file store supports brotli, range and conditional tile requests', async () => {
  await withPackage(async (base) => {
    const url = `${base}/v1/packages/test-region/tiles/default-light/0/0/0.mvt`
    const br = await fetch(url, { headers: { 'Accept-Encoding': 'br' } })
    assert.equal(br.status, 200)
    assert.equal(br.headers.get('content-encoding'), 'br')

    const range = await fetch(url, {
      headers: { Range: 'bytes=0-9', 'Accept-Encoding': 'identity' },
    })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('content-range'), 'bytes 0-9/128')
    assert.equal((await range.arrayBuffer()).byteLength, 10)

    const first = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } })
    const etag = first.headers.get('etag')
    const cached = await fetch(url, {
      headers: { 'If-None-Match': etag, 'Accept-Encoding': 'identity' },
    })
    assert.equal(cached.status, 304)
  })
})

test('a missing tile inside the package zoom range returns a valid empty MVT', async () => {
  await withPackage(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/test-region/tiles/default-light/14/0/0.mvt`,
      { headers: { 'Accept-Encoding': 'identity' } },
    )
    assert.equal(response.status, 200)
    const decoded = new VectorTile(new PbfReader(
      new Uint8Array(await response.arrayBuffer()),
    ))
    assert.equal(Object.keys(decoded.layers).length, 0)
  })
})

test('an empty mounted root does not silently serve the fixture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-map-empty-'))
  const server = createMapDataServer({ dataRoot: root })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const base = `http://127.0.0.1:${address.port}`
    const catalog = await fetch(`${base}/v1/catalog`)
    assert.equal(catalog.status, 200)
    assert.deepEqual(await catalog.json(), { packages: [] })
    const tile = await fetch(
      `${base}/v1/packages/fixture-region/tiles/default-light/0/0/0.mvt`,
    )
    assert.equal(tile.status, 404)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid region names are rejected before filesystem access', async () => {
  await withPackage(async (base) => {
    const response = await fetch(
      `${base}/v1/packages/bad%21region/manifest`,
    )
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'MAP_DATA_400')
  })
})

test('file store serves versioned float32 terrain tiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-map-terrain-'))
  const packageDir = join(root, 'terrain-region')
  const terrainDir = join(packageDir, 'terrain', '3', '2')
  await mkdir(join(packageDir, 'tiles', '0', '0'), { recursive: true })
  await mkdir(terrainDir, { recursive: true })
  await writeFile(join(packageDir, 'manifest.json'), JSON.stringify({
    ...MANIFEST,
    region_code: 'terrain-region',
    terrain: {
      enabled: true,
      format: 'float32',
      tile_path: '/v1/packages/terrain-region/terrain/{z}/{x}/{y}.dem',
      min_zoom: 3,
      max_zoom: 14,
    },
  }))
  await writeFile(join(packageDir, 'tiles', '0', '0', '0.mvt'), buildFixtureTile())
  const heights = new Float32Array([0, 120.5, -4])
  await writeFile(
    join(terrainDir, '1.dem'),
    Buffer.from(heights.buffer),
  )
  const server = createMapDataServer({ dataRoot: root })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const base = `http://127.0.0.1:${address.port}`
    const response = await fetch(
      `${base}/v1/packages/terrain-region/terrain/3/2/1.dem`,
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    assert.equal(response.headers.get('x-map-package-version'), MANIFEST.package_version)
    assert.deepEqual(
      Array.from(new Float32Array(await response.arrayBuffer())),
      [0, 120.5, -4],
    )

    const stale = await fetch(
      `${base}/v1/packages/terrain-region/terrain/3/2/1.dem?v=stale`,
    )
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).error.code, 'MAP_DATA_VERSION_409')
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
    await rm(root, { recursive: true, force: true })
  }
})
