/** 在真正的两个区域上跑流量探针，防止选定一个包或忽略没压缩的字节。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createMapDataServer } from '../services/map-data/server.mjs'
import { buildFixtureTile } from '../services/map-data/fixture.mjs'

async function setup(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'luduo-transfer-'))
  for (const [region, west] of [['A', -5], ['B', 0]]) {
    const folder = join(dataRoot, region)
    await mkdir(join(folder, 'tiles/0/0'), { recursive: true })
    await writeFile(join(folder, 'manifest.json'), JSON.stringify({
      format: 'mvt', region_code: region, bbox: [west, -10, west + 5, 10],
      min_zoom: 0, max_zoom: 0, style_profile: 'default-light', package_version: 'A',
    }))
    await writeFile(join(folder, 'tiles/0/0/0.mvt'), buildFixtureTile())
  }
  const server = createMapDataServer({ dataRoot, compression: 'identity' }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dataRoot, { recursive: true, force: true })
  })
  return 'http://127.0.0.1:' + server.address().port
}

async function probe(url, center, budget) {
  const child = spawn(process.execPath, ['packages/map-sdk/scripts/viewport-budget.ts'], {
    env: { ...process.env, MAP_DATA_URL: url, MAP_VIEWPORT_CENTER: center,
      MAP_VIEWPORT_ZOOM: '9', MAP_VIEWPORT_BUDGET_BYTES: String(budget) },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = '', errors = ''
  child.stdout.on('data', part => { output += part })
  child.stderr.on('data', part => { errors += part })
  const [code] = await once(child, 'close')
  assert.ok(output, errors)
  return { code, result: JSON.parse(output) }
}

test('4K probe measures all covering sources and enforces uncompressed bytes', async t => {
  const url = await setup(t)
  const { result, code } = await probe(url, '0,0', 1)
  assert.equal(code, 1)
  assert.deepEqual(result.regions, ['A', 'B'])
  assert.equal(result.plannedTiles, 2)
  assert.equal(result.transferBytes, 2 * buildFixtureTile().byteLength)
  assert.equal(result.gzipBytes, 0)
  assert.equal(result.pass, false)
  assert.equal((await probe(url, '0,0', 1024 * 1024)).code, 0)
})

test('4K probe reports uncovered viewports without a false success', async t => {
  const { code, result } = await probe(await setup(t), '30,30', 1024)
  assert.equal(code, 1)
  assert.equal(result.plannedTiles, 0)
  assert.equal(result.pass, false)
})
