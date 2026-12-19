import assert from 'node:assert/strict'
import test from 'node:test'

import * as sdk from '../src/core/tile-coverage.ts'
import { TileScheduler } from '../src/core/tile-scheduler.ts'

const view = { center: [1, 0] as const, zoom: 6.2, bearing: 0, pitch: 0 }
const viewport = { width: 1024, height: 700 }
const west = { region: 'west', version: '1', style: 'default-light',
  bounds: [-12, -8, 1, 8] as const, minZoom: 0, maxZoom: 12 }
const east = { ...west, region: 'east', bounds: [1, -8, 12, 8] as const, minZoom: 6 }
const world = { ...west, region: 'world', bounds: [-180, -85, 180, 85] as const, maxZoom: 5 }

function plan(sources: sdk.VectorTileSource[] = [west, east], zoom = view.zoom, limit = 128) {
  assert.equal(typeof sdk.planVectorTileCoverage, 'function')
  return sdk.planVectorTileCoverage({ ...view, zoom }, viewport, sources, limit)
}

test('a tile straddling two package bounds keeps both disjoint parts and keys', () => {
  const group = plan().filter(({ tile }) => tile.x === 32 && tile.y === 31)
  const [eastern, western] = group.sort((a, b) => String(a.source.region).localeCompare(String(b.source.region)))

  assert.equal(eastern.source.region, 'east')
  assert.equal(western.source.region, 'west')
  assert.equal(eastern.coverage[0].minX, western.coverage[0].maxX)
  assert.notEqual(eastern.key, western.key)
})

test('leaving all installed coverage drops the previous drawable tiles', () => {
  const before = plan()
  assert.ok(before.length)
  assert.deepEqual(sdk.resolveVectorTileCoverage([], before, () => true), [])
})

test('a rotated or world-edge viewport still loads the visible installed tiles', () => {
  const nearEdge = { ...world, bounds: [170, -5, 180, 5] as const }
  for (const bearing of [0, 90]) {
    const tiles = sdk.planVectorTileCoverage({ ...view, center: [179, 0], zoom: 5, bearing },
      viewport, [nearEdge], 128)
    assert.ok(tiles.length > 0)
  }
})

test('never requests a level below the package minimum or above the maximum', () => {
  const overview = plan([east, world], 4.4)
  const detail = plan([east, world], 6.4)

  assert.ok(overview.length > 0)
  assert.ok(overview.every(row => row.source.region === 'world' && row.tile.z === 4))
  assert.ok(detail.some(row => row.source.region === 'east' && row.tile.z === 6))
  assert.ok(detail.some(row => row.source.region === 'world' && row.tile.z === 5))
  assert.deepEqual(plan([east], 4.4), [])
})

test('visible tile limit is shared by both sources', () => {
  const rows = plan([west, east], view.zoom, 4)
  assert.equal(rows.length, 4)
  assert.deepEqual(new Set(rows.map(row => row.source.region)), new Set(['west', 'east']))
})

test('old coverage is retained until the replacement is drawable', () => {
  const before = plan([west, east], 6.2)
  const targets = plan([west, east], 7.25)
  const firstTarget = targets[0]
  const available = new Set(before.map(row => row.key))
  const during = sdk.resolveVectorTileCoverage(targets, before, row => available.has(row.key))
  assert.deepEqual(during.map(row => row.key), before.map(row => row.key))

  available.add(firstTarget.key)
  const partial = sdk.resolveVectorTileCoverage(targets, before, row => available.has(row.key))
  assert.equal(partial.at(-1)?.key, firstTarget.key)
  assert.ok(partial.some(row => row.tile.z === 6))
  assert.ok(partial.flatMap(row => row.coverage).length >= partial.length)

  const after = sdk.resolveVectorTileCoverage(targets, partial, () => true)
  assert.deepEqual(after, targets)
})

test('same coordinate from two package versions uses independent scheduling and cache entries', async () => {
  const scheduler = new TileScheduler({ baseUrl: '/tiles', style: 'default-light' })
  const tile = { z: 1, x: 0, y: 0 }
  const first = scheduler.request(tile, async () => Uint8Array.of(1).buffer, 'west:1')
  const second = scheduler.request(tile, async () => Uint8Array.of(2).buffer, 'east:2')

  const bytes = (await Promise.all([first, second])).map(buffer => new Uint8Array(buffer)[0])
  assert.deepEqual(bytes, [1, 2])
})
