/** 用运行中的读取服务覆盖挂载中断、坏包隔离和原子指针切换。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createMapDataServer } from '../server.mjs'

const version = '北区 1'
const baseManifest = {
  format: 'mvt', region_code: 'GOOD', package_version: version,
  style_profile: 'default-light', bbox: [-10, 0, 10, 20], min_zoom: 0, max_zoom: 14,
}
const terrain = {
  enabled: true, format: 'float32', min_zoom: 0, max_zoom: 1,
  tile_path: '/v1/packages/GOOD/terrain/{z}/{x}/{y}.dem',
}

async function mount(t) {
  const directory = await mkdtemp(join(tmpdir(), 'luduo-catalog-'))
  const root = join(directory, 'mapdata')
  await mkdir(root)
  const log = []
  const server = createMapDataServer({ dataRoot: root, onError: event => log.push(event) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const get = path => fetch('http://127.0.0.1:' + server.address().port + path)
  async function put(region, manifest, name = 'manifest.json') {
    await mkdir(join(root, region), { recursive: true })
    const data = typeof manifest === 'string' ? manifest : JSON.stringify(manifest)
    await writeFile(join(root, region, name), data)
  }
  return { root, get, put, log }
}

async function unavailable(response, code) {
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error.code, code)
  assert.doesNotMatch(JSON.stringify(body), /luduo-catalog|manifest\.json|stack|token/i)
}

test('a lost or invalid mount never looks like an empty healthy catalog and recovers live', async t => {
  const { root, get, log } = await mount(t)
  assert.equal((await get('/readyz')).status, 200)
  await rename(root, root + '-saved')
  assert.equal((await get('/healthz')).status, 200)
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  await unavailable(await get('/v1/catalog'), 'MAP_DATA_CATALOG_503')
  await writeFile(root, 'invalid mount')
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  assert.equal((await get('/healthz')).status, 200)
  await rename(root, root + '-file')
  await rename(root + '-saved', root)
  assert.equal((await get('/readyz')).status, 200)
  assert.equal(log.length, 3)
  assert.ok(log.every(entry => entry.status === 503 && entry.correlationId))
  assert.doesNotMatch(JSON.stringify(log), /luduo-catalog|manifest\.json/)
})

test('bad packages fail readiness while healthy packages remain discoverable', async t => {
  const { get, put } = await mount(t)
  await put('BAD', '{token:broken')
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  await unavailable(await get('/v1/catalog'), 'MAP_DATA_CATALOG_503')
  const broken = await get('/v1/packages/BAD/manifest')
  assert.equal(broken.status, 500)
  assert.doesNotMatch(await broken.text(), /luduo-catalog|token|manifest\.json/)
  await put('GOOD', baseManifest)
  const catalog = await (await get('/v1/catalog')).json()
  assert.deepEqual(catalog.packages.map(p => p.region_code), ['GOOD'])
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  await put('BAD', { ...baseManifest, region_code: 'BAD' })
  assert.equal((await (await get('/readyz')).json()).packages, 2)
})

test('unrelated directories and tombstones are ignored, invalid active pointers are detected', async t => {
  const { root, get, put } = await mount(t)
  await mkdir(join(root, 'lost+found'))
  await mkdir(join(root, 'cache'))
  await put('OLD', { current: null, deleted: true }, '.active.json')
  assert.equal((await (await get('/readyz')).json()).packages, 0)
  for (const pointer of [null, [], {}, { current: 0 }, { current: null }, { current: 'a'.repeat(32) }]) {
    await put('GOOD', pointer, '.active.json')
    await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  }
  await put(join('.revisions', 'a'.repeat(32), 'GOOD'), baseManifest)
  assert.equal((await (await get('/readyz')).json()).packages, 1)
})

test('old version precedes a missing tile, wrong format and changed zoom after a switch', async t => {
  const { get, put } = await mount(t)
  await put('GOOD', { ...baseManifest, terrain })
  for (const path of ['tiles/old/15/0/0.mvt', 'terrain/1/0/0.dem', 'terrain/0/0/0.png']) {
    const result = await get('/v1/packages/GOOD/' + path + '?v=old')
    assert.equal(result.status, 409)
    assert.equal((await result.json()).error.code, 'MAP_DATA_VERSION_409')
  }
})

test('terrain checks the suffix and sends safe version and content validators', async t => {
  const { root, get, put } = await mount(t)
  await put('GOOD', { ...baseManifest, terrain })
  await mkdir(join(root, 'GOOD', 'terrain', '0', '0'), { recursive: true })
  await writeFile(join(root, 'GOOD', 'terrain', '0', '0', '0.dem'), Buffer.alloc(16))
  const url = '/v1/packages/GOOD/terrain/0/0/0.'
  assert.equal((await get(url + 'png')).status, 404)
  const result = await get(url + 'dem')
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('x-map-package-version'), encodeURIComponent(version))
  assert.match(result.headers.get('etag'), /^"[a-zA-Z0-9_-]+"$/)
  await put('GOOD', { ...baseManifest, terrain: { ...terrain,
    tile_path: terrain.tile_path.replace('GOOD', 'OTHER') } })
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
})

test('malformed path escaping is a client error on all HTTP routes', async t => {
  const { get } = await mount(t)
  for (const path of ['/v1/packages/%zz/manifest', '/v1/fonts/%ED.woff2', '/v1/sprite/%A.svg']) {
    const result = await get(path)
    assert.equal(result.status, 400)
    assert.equal((await result.json()).error.code, 'MAP_DATA_400')
  }
})

test('the package root never follows linked manifests or tile directories', async t => {
  const { root, get, put } = await mount(t)
  await put('GOOD', baseManifest)
  await symlink(join(root, 'GOOD'), join(root, 'LINK'), 'junction')
  await symlink(root, join(root, 'GOOD', 'tiles'), 'junction')
  await unavailable(await get('/readyz'), 'MAP_DATA_READY_503')
  for (const path of ['LINK/manifest', 'GOOD/tiles/default-light/0/0/0.mvt']) {
    const response = await get('/v1/packages/' + path)
    assert.equal(response.status, 500)
    assert.doesNotMatch(await response.text(), /luduo-catalog/)
  }
})
