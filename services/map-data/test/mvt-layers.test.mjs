/** 按图层读取时保留原始字段、层级与可缓存的有效空瓦片。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

import { buildFixtureTile } from '../fixture.mjs'
import { createMapDataServer } from '../server.mjs'

function encoded(name, id) {
  const feature = { type: 2, id, tags: { ref: 'R' + id }, geometry: [[[0, 0], [1, 1]]] }
  return vtpbf.fromGeojsonVt({ [name]: { features: [feature] } }, { extent: 1024, version: 2 })
}

async function mount(t) {
  const root = await mkdtemp(join(tmpdir(), 'luduo-layers-'))
  const folder = join(root, 'DEMO')
  await mkdir(join(folder, 'tiles/0/0'), { recursive: true })
  await writeFile(join(folder, 'manifest.json'), JSON.stringify({
    format: 'mvt', region_code: 'DEMO', package_version: 'A',
    min_zoom: 0, max_zoom: 0, style_profile: 'default-light', bbox: [-180, -85, 180, 85],
    vector_layers: ['base', 'cycling_routes', 'hiking_routes', 'transit'],
  }))
  const data = Buffer.concat([buildFixtureTile(), encoded('cycling_routes', 8), encoded('transit', 1)])
  await writeFile(join(folder, 'tiles/0/0/0.mvt'), data)
  const server = createMapDataServer({ dataRoot: root }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port + '/v1'
  const path = base + '/packages/DEMO/tiles/default-light/0/0/0.mvt?v=A'
  return { base, path, data }
}

test('a host may retrieve base and optional MVT layers independently with distinct ETags', async t => {
  const { base, path, data } = await mount(t)
  const catalog = await (await fetch(base + '/catalog')).json()
  assert.equal(catalog.packages[0].layer_filter, true)
  const complete = await fetch(path)
  assert.deepEqual(Buffer.from(await complete.arrayBuffer()), data)
  const plain = await fetch(path + '&layers=base')
  assert.deepEqual(new Uint8Array(await plain.arrayBuffer()), buildFixtureTile())
  const selected = await fetch(path + '&layers=cycling_routes%2Ctransit', {
    headers: { 'if-none-match': plain.headers.get('etag') },
  })
  assert.equal(selected.status, 200)
  assert.notEqual(plain.headers.get('etag'), selected.headers.get('etag'))
  const layers = new VectorTile(new PbfReader(new Uint8Array(await selected.arrayBuffer()))).layers
  assert.deepEqual(Object.keys(layers), ['cycling_routes', 'transit'])
  assert.equal(layers.cycling_routes.extent, 1024)
  assert.equal(layers.cycling_routes.feature(0).properties.ref, 'R8')
})

test('empty layers give a parseable tile and invalid selections are rejected', async t => {
  const { path } = await mount(t)
  const empty = await fetch(path + '&layers=hiking_routes')
  assert.equal(empty.status, 200)
  const bytes = new Uint8Array(await empty.arrayBuffer())
  assert.ok(bytes.length > 0)
  assert.deepEqual(Object.keys(new VectorTile(new PbfReader(bytes)).layers), [])
  for (const query of ['', 'base,,transit', 'bogus', 'base&layers=transit']) {
    const result = await fetch(path + '&layers=' + query)
    assert.equal(result.status, 400)
    assert.equal((await result.json()).error.code, 'MAP_DATA_400')
  }
})
