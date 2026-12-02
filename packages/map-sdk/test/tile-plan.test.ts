import assert from 'node:assert/strict'
import test from 'node:test'

import { planTiles } from '../src/core/tile-plan.ts'

const VIEW = {
  center: [116.4074, 39.9042] as const,
  zoom: 14,
  bearing: 0,
  pitch: 0,
}
const FOUR_K = { width: 3840, height: 2160 }

test('4K planning caps the number of requested tiles', () => {
  const plan = planTiles(VIEW, FOUR_K, { maxTiles: 96 })

  assert.equal(plan.level, 14)
  assert.ok(plan.tiles.length <= 96)
  assert.ok(plan.tiles.length > 0)
})

test('weak-network planning uses a coarser level and fewer tiles', () => {
  const full = planTiles(VIEW, FOUR_K)
  const weak = planTiles(VIEW, FOUR_K, { reduceDetail: 2, maxTiles: 48 })

  assert.equal(weak.level, 12)
  assert.ok(weak.tiles.length < full.tiles.length)
  assert.ok(weak.tiles.length <= 48)
})

test('planning prioritizes tiles near the viewport center', () => {
  const plan = planTiles(
    { ...VIEW, zoom: 4 },
    { width: 1024, height: 768 },
    { maxTiles: 4 },
  )
  const first = plan.tiles[0]

  assert.ok(first.x >= 12 && first.x <= 14)
  assert.ok(first.y >= 5 && first.y <= 7)
})

test('overzoom keeps source tiles at the package maximum level', () => {
  const plan = planTiles(
    { ...VIEW, zoom: 15.4 },
    { width: 1280, height: 800 },
    { maxTileZoom: 14, maxTiles: 64 },
  )

  assert.equal(plan.level, 14)
  assert.ok(plan.tiles.length > 0)
  assert.ok(plan.tiles.every((tile) => tile.z === 14))
})
