/** 离线派生新版本时不改写来源，最深层、地点和元数据均可复核。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

import { createFileStore } from '../store.mjs'
import { derivePackage } from '../tools/derive-package.mjs'
import { compactOverview } from '../tools/overview.mjs'
import { writeSearchDatabase } from '../tools/search-index-db.mjs'

const xy = Array.from({ length: 700 }, (_, i) => [i * 4, 64 + (i % 3)])
const tile = Buffer.from(vtpbf.fromGeojsonVt({
  transportation: { features: [
    { id: 1, type: 2, tags: { class: 'trunk', name: 'Road' }, geometry: [xy] },
    { id: 2, type: 2, tags: { class: 'service' }, geometry: [xy] },
  ] },
  park: { features: [{ id: 4, type: 3, tags: { name: 'Green' }, geometry: [
    [[0, 0], [4096, 0], [4096, 4096], [0, 4096], [0, 0]],
    [[10, 10], [10, 11], [11, 11], [11, 10], [10, 10]],
  ] }] },
  place: { features: [{ id: 5, type: 1, tags: { name: 'Pré' }, geometry: [[2048, 2048]] }] },
}, { extent: 4096, version: 2 }))

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'luduo-derive-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = join(root, 'original')
  const out = join(root, 'delivery', 'DEMO')
  for (const z of [0, 1]) {
    const folder = join(input, 'tiles', String(z), '0')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '0.mvt'), tile)
  }
  writeFileSync(join(input, 'manifest.json'), JSON.stringify({
    region_code: 'DEMO', region_name: 'Demo', package_version: 'v1', format: 'mvt',
    min_zoom: 0, max_zoom: 1, style_profile: 'default-light', bbox: [-180, -85, 180, 85],
    attribution: 'Synthetic', search_index_version: 'v1', search_format: 'sqlite-fts5',
  }))
  writeSearchDatabase(join(input, 'search.sqlite'), { regionCode: 'DEMO', packageVersion: 'v1',
    indexVersion: 'v1', places: [{ id: '1', name: 'Pré', lon: 0, lat: 0, category: 'other' }] })
  return { root, input, out, version: 'v2', compactOverviews: true }
}

test('a compact overview protects winding, small holes, points and visible road properties', () => {
  const data = compactOverview(tile, 12)
  assert.ok(data.length < tile.length / 2)
  const { transportation, park, place } = new VectorTile(new PbfReader(data)).layers
  assert.equal(transportation.length, 1)
  assert.equal(transportation.feature(0).id, 1)
  assert.equal(transportation.feature(0).properties.name, 'Road')
  assert.equal(transportation.feature(0).loadGeometry()[0].length, 2)
  assert.equal(place.feature(0).properties.name, 'Pré')
  const rings = park.feature(0).loadGeometry()
  assert.deepEqual(rings.map(ring => ring.length), [5, 5])
  assert.equal(park.extent, 4096)
  assert.equal(rings[1][1].y, 11)
})

test('derivation keeps native detail and original search data while publishing new metadata', async t => {
  const options = setup(t)
  const { input, out, root } = options
  const original = readFileSync(join(input, 'search.sqlite'))
  const result = await derivePackage(options)
  assert.equal(result.package_version, 'v2')
  assert.equal(result.attribution, 'Synthetic')
  assert.equal(result.tile_count, 2)
  const low = readFileSync(join(out, 'tiles/0/0/0.mvt'))
  assert.ok(low.length < tile.length)
  assert.deepEqual(readFileSync(join(out, 'tiles/1/0/0.mvt')), tile)
  assert.equal(result.total_bytes, low.length + tile.length)
  assert.equal(result.tile_checksum, createHash('sha256').update(low).update(tile).digest('hex'))
  assert.deepEqual(readFileSync(join(input, 'tiles/0/0/0.mvt')), tile)
  assert.deepEqual(readFileSync(join(input, 'search.sqlite')), original)
  const store = createFileStore(join(root, 'delivery'))
  try {
    assert.equal(store.readiness().packages, 1)
    assert.equal(store.searchAll('Pré').results[0].region_code, 'DEMO')
  } finally {
    store.close()
  }
})

test('a common source yields byte-stable regional subsets with locally rebuilt indexes', async t => {
  const options = setup(t)
  const { root, input } = options
  const out = join(root, 'delivery', 'PART')
  const meta = JSON.parse(readFileSync(join(input, 'manifest.json')))
  meta.vector_layers = ['base', 'transit']
  meta.terrain = { enabled: true, format: 'float32', min_zoom: 1, max_zoom: 1,
    tile_path: '/v1/packages/DEMO/terrain/{z}/{x}/{y}.dem' }
  writeFileSync(join(input, 'manifest.json'), JSON.stringify(meta))
  const places = [
    { id: '1', name: 'West', layer: 'address', lon: -1, lat: 1 },
    { id: '2', name: 'East', layer: 'poi', lon: 1, lat: 1 },
  ]
  writeSearchDatabase(join(input, 'search.sqlite'), { regionCode: 'DEMO', packageVersion: 'v1',
    indexVersion: 'v1', places })
  writeFileSync(join(input, 'search.json'), JSON.stringify({ places, region_code: 'DEMO' }))
  mkdirSync(join(input, 'tiles/1/1'))
  writeFileSync(join(input, 'tiles/1/1/0.mvt'), tile)
  for (const col of [0, 1]) {
    const dir = join(input, 'terrain', '1', String(col))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '0.dem'), Buffer.alloc(36))
  }
  const result = await derivePackage({ ...options, out, compactOverviews: false,
    bounds: '-3,0,0,3', code: 'PART', name: '西部' })
  assert.deepEqual(result.bbox, [-3, 0, 0, 3])
  assert.equal(result.region_code, 'PART')
  assert.equal(result.source_region, 'DEMO')
  assert.deepEqual(result.vector_layers, ['base'])
  assert.equal(result.terrain_count, 1)
  assert.equal(result.tile_count, 2)
  assert.equal(result.search_entries, 1)
  assert.deepEqual(readFileSync(join(out, 'tiles/1/0/0.mvt')), tile)
  assert.equal(existsSync(join(out, 'tiles/1/1/0.mvt')), false)
  assert.equal(existsSync(join(out, 'terrain/1/1/0.dem')), false)
  const json = JSON.parse(readFileSync(join(out, 'search.json')))
  assert.equal(json.region_code, 'PART')
  assert.deepEqual(json.places.map(p => p.name), ['West'])
  const store = createFileStore(join(root, 'delivery'))
  try {
    assert.equal(store.terrain('PART', 1, 0, 0).data.length, 36)
    assert.equal(store.searchAll('West').results[0].region_code, 'PART')
    assert.equal(store.searchAll('East').results.length, 0)
  } finally { store.close() }
})

test('regional extracts must be fully covered and geographically valid', async t => {
  const options = setup(t)
  for (const bounds of ['-1,-90,1,85', '1,0,-1,0', '0,0,1,', '-1,1,0,0']) {
    await assert.rejects(derivePackage({ ...options, bounds }), /范围/)
    assert.equal(existsSync(options.out), false)
  }
  await assert.rejects(derivePackage({ ...options, code: 'NEW' }), /范围/)
})

test('derivation rejects same version, nested outputs, stale source and existing targets', async t => {
  const options = setup(t)
  const { input, out } = options
  await assert.rejects(derivePackage({ ...options, version: 'v1' }), /版本/)
  await assert.rejects(derivePackage({ ...options, out: join(input, 'nested') }), /目录/)
  assert.equal(existsSync(join(input, 'nested')), false)
  writeFileSync(join(input, '.active.json'), '{}')
  await assert.rejects(derivePackage(options), /活动|指针/)
  assert.equal(existsSync(out), false)
  await assert.rejects(derivePackage({ ...options, out: input }), /目录/)
})

function route(layer, mode, id) {
  return JSON.stringify({
    type: 'Feature', geometry: { type: 'LineString', coordinates: [[-7, 0.5], [-1, 1]] },
    properties: { layer, route: mode, route_id: id, osm_way: 100, name: 'Path', ref: 'L' + id,
      surface: 'asphalt', network: 'lcn', colour: '#fa5102' },
  })
}

test('thematic layers are actual MVT features and retain the source tile byte prefix', async t => {
  const options = setup(t)
  const routes = join(options.root, 'input.geojsonl')
  writeFileSync(routes, [
    route('hiking_routes', 'hiking', 10), route('cycling_routes', 'bicycle', 11),
    route('transit', 'subway', 12), route('transit', 'tram', 13),
  ].join('\n'))
  const result = await derivePackage({ ...options, routes })
  assert.deepEqual(result.vector_layers, ['base', 'hiking_routes', 'cycling_routes', 'transit'])
  const raw = readFileSync(join(options.out, 'tiles/1/0/0.mvt'))
  assert.ok(raw.subarray(0, tile.length).equals(tile))
  const layers = new VectorTile(new PbfReader(raw)).layers
  assert.equal(layers.transit.length, 2)
  assert.equal(layers.transit.feature(0).properties.route, 'subway')
  assert.equal(layers.transit.feature(1).properties.route, 'tram')
  assert.equal(layers.cycling_routes.feature(0).properties.surface, 'asphalt')
  assert.equal(layers.hiking_routes.feature(0).properties.route_id, 10)
  assert.equal(layers.place.feature(0).properties.name, 'Pré')
})

test('missing route coverage never advertises a layer and malformed streams leave no output', async t => {
  const options = setup(t)
  const routes = join(options.root, 'input.geojsonl')
  writeFileSync(routes, route('base', 'subway', 3))
  await assert.rejects(derivePackage({ ...options, routes }), /图层/)
  assert.equal(existsSync(options.out), false)
  writeFileSync(routes, JSON.stringify({
    type: 'Feature', geometry: { type: 'Point', coordinates: [120, -30] },
    properties: { layer: 'transit', station: 'subway', route: 'subway', route_id: 2, osm_node: 3 },
  }))
  const result = await derivePackage({ ...options, routes })
  assert.deepEqual(result.vector_layers, ['base'])
})

test('geographic elevation subsets publish correct templates and attribution', async t => {
  const options = setup(t)
  const terrainDir = join(options.root, 'elevations')
  const folder = join(terrainDir, '1', '0')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '0.dem'), Buffer.alloc(4 * 3 * 3))
  const result = await derivePackage({ ...options, terrainDir, terrainAttribution: 'Local heights' })
  assert.equal(result.attribution, 'Synthetic · Local heights')
  assert.deepEqual(result.terrain, { enabled: true, format: 'float32', min_zoom: 1, max_zoom: 1,
    tile_path: '/v1/packages/DEMO/terrain/{z}/{x}/{y}.dem' })
  assert.equal(result.terrain_count, 1)
  const store = createFileStore(join(options.root, 'delivery'))
  t.after(() => store.close())
  assert.equal(store.terrain('DEMO', 1, 0, 0).data.length, 36)
})

test('invalid numeric DEMs cannot be advertised as usable terrain', async t => {
  const options = setup(t)
  const terrainDir = join(options.root, 'elevations')
  const folder = join(terrainDir, '0', '0')
  mkdirSync(folder, { recursive: true })
  for (const invalid of [Buffer.alloc(15), Buffer.alloc(16, 255), Buffer.alloc(20)]) {
    writeFileSync(join(folder, '0.dem'), invalid)
    await assert.rejects(derivePackage({ ...options, terrainDir }), /高程/)
    assert.equal(existsSync(options.out), false)
  }
})
