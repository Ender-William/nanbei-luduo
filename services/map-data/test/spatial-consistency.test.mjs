/** 检验坐标命中和跨区域检索在实际限制与重叠数据下的结果。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import vtpbf from 'vt-pbf'

import { findFeatureAt, lonLatToTile } from '../feature-at.mjs'
import { createMapDataServer } from '../server.mjs'
import { createFileStore } from '../store.mjs'
import { writeSearchDatabase } from '../tools/search-index-db.mjs'

const origin = { z: 0, x: 0, y: 0 }
const near = { lon: 0, lat: 0, sort: 'distance' }

function poi(id, name, lon, lat = 0) {
  return { id, name, lon, lat, layer: 'poi', category: 'park' }
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'luduo-spatial-'))
  const store = createFileStore(root)
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  async function add(id, places, options = {}) {
    const path = join(root, id)
    await mkdir(path)
    const manifest = {
      format: 'mvt', region_code: id, region_name: id, package_version: 'v1',
      min_zoom: 0, max_zoom: 10, style_profile: 'default-light',
      search_format: options.json ? 'json' : 'sqlite-fts5', search_index_version: 'idx',
      bbox: options.bbox ?? [-180, -85, 180, 85],
    }
    await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest))
    if (options.json) {
      return writeFile(join(path, 'search.json'), JSON.stringify({ places, index_version: 'idx' }))
    }
    const db = join(path, 'search.sqlite')
    if (options.broken) return writeFile(db, 'malformed')
    writeSearchDatabase(db, { regionCode: id, packageVersion: 'v1',
      indexVersion: options.index ?? 'idx', places })
  }
  return { store, add }
}

test('feature picking uses each layer extent and wraps longitude 180 consistently', () => {
  const data = vtpbf.fromGeojsonVt({ poi: { features: [
    { type: 1, id: 77, tags: { name: 'Marker' }, geometry: [[512, 512]] },
    { type: 1, id: 78, tags: { name: 'West' }, geometry: [[0, 512]] },
  ] } }, { extent: 1024, version: 2 })
  assert.equal(findFeatureAt(data, origin, 0, 0, 1)?.id, '77')
  assert.equal(findFeatureAt(data, origin, 180, 0, 1)?.id, '78')
  assert.deepEqual(lonLatToTile(180, 0, 7), lonLatToTile(-180, 0, 7))
})

test('exact and closest matches survive the SQL and legacy candidate limits', async t => {
  const { store, add } = await setup(t)
  const far = Array.from({ length: 420 }, (_, i) => poi(String(i), 'River park ' + i, 3 + i / 200))
  for (const id of ['JSON', 'SQL']) {
    await add(id, [...far, poi('winner', 'River', 0.1)], { json: id === 'JSON' })
    for (const opts of [near, {}]) {
      assert.equal(store.search(id, 'River', '', 1, opts).results[0].id, 'winner')
    }
  }
})

test('old JSON and SQLite indexes never return buffered features outside actual package bounds', async t => {
  const { store, add } = await setup(t)
  const outside = Array.from({ length: 410 }, (_, i) => poi('outside-' + i, 'Hill', -2.1 - i / 200))
  const rows = [...outside, poi('inside', 'Hill park', 1.5), poi('edge', 'Hill edge', 1.9, 1)]
  const bbox = [1, -1, 1.9, 1]
  for (const id of ['JSON', 'SQL']) {
    await add(id, rows, { json: id === 'JSON', bbox })
    const query = options => store.search(id, 'Hill', '', 40, options).results.map(p => p.id).sort()
    assert.deepEqual(query({}), ['edge', 'inside'])
    assert.deepEqual(query({ bbox: [-10, -1, 1.8, 1] }), ['inside'])
    assert.deepEqual(query({ bbox: [-10, -1, -1, 1] }), [])
  }
  const result = store.searchAll('Hill', '', 1, { sort: 'distance', lon: -2, lat: 0 })
  assert.equal(result.results[0].id, 'inside')
})

test('distance uses a globe across the date line, at high latitude and below 10 metres', async t => {
  const { store, add } = await setup(t)
  const far = Array.from({ length: 180 }, (_, i) => poi(String(i), 'Ice', 179.999, 79.98))
  await add('GLOBE', [...far, poi('winner', 'Ice', -179.999, 80)])
  const polar = { lon: 179.999, lat: 80, sort: 'distance' }
  assert.equal(store.search('GLOBE', '', '', 1, polar).results[0].id, 'winner')
  await add('LOCAL', [poi('a', 'A', 0.00004), poi('z', 'Z', 0.00001)])
  assert.equal(store.searchAll('', '', 1, near).results[0].id, 'z')
})

test('RTree bounds are rechecked against exact coordinates', async t => {
  const { store, add } = await setup(t)
  await add('PRECISE', [poi('outside', 'Gate', 110.0000001)])
  const result = store.searchAll('', '', 10, { bbox: [100, -5, 110, 5] })
  assert.equal(result.results.length, 0)
})

test('overlap deduplication prefers the same region as feature picking', async t => {
  const { store, add } = await setup(t)
  await add('A_WIDE', [poi('outside', 'River', 0)])
  await add('Z_CITY', [poi('inside', 'River', 0)], { bbox: [-1, -1, 1, 1] })
  assert.deepEqual(store.searchAll('River').results.map(p => p.region_code), ['Z_CITY'])
})

test('a stale or unreadable search index cannot replace or silence healthy results', async t => {
  const { store, add } = await setup(t)
  await add('BAD', [], { broken: true })
  await add('OLD', [poi('old', 'Gate', 0)], { index: 'mismatch' })
  assert.throws(() => store.searchAll('Gate'), error => error.code === 'MAP_DATA_SEARCH_503')
  await add('VALID', [poi('good', 'Gate', 0)])
  assert.deepEqual(store.searchAll('Gate').results.map(place => place.id), ['good'])
  assert.equal(store.searchAll('not-there').results.length, 0)
})

test('fixture and package modes validate filters, paired coordinates and JSON shape identically', async t => {
  const { store } = await setup(t)
  for (const config of [{}, { store }]) {
    const server = createMapDataServer(config).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port + '/v1/search'
    try {
      for (const suffix of ['?sort=distance', '?lon=10', '?lat=49', '?bbox=200,0,210,10']) {
        assert.equal((await fetch(base + suffix)).status, 400)
      }
      for (const body of [{ q: {} }, { lon: [1], lat: 2 }, { bbox: [1, 2, null, 4] }]) {
        const response = await fetch(base, { method: 'POST', body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' } })
        assert.equal(response.status, 400)
      }
      const result = await (await fetch(base + '?bbox=0,0,1,1')).json()
      assert.deepEqual(result.results, [])
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }
})
