import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_LATITUDE,
  lonLatToWorld,
  tileToWorldRect,
  worldToLonLat,
} from '../src/core/mercator.ts'

test('Web Mercator converts Beijing to a round-trippable world point', () => {
  const point = lonLatToWorld([116.4074, 39.9042])
  const [lon, lat] = worldToLonLat(point)

  assert.ok(point[0] > 0.8 && point[0] < 0.83)
  assert.ok(point[1] > 0.37 && point[1] < 0.39)
  assert.ok(Math.abs(lon - 116.4074) < 1e-9)
  assert.ok(Math.abs(lat - 39.9042) < 1e-9)
})

test('Web Mercator clamps latitude to the tile-safe limit', () => {
  const [, maxY] = lonLatToWorld([0, 90])
  const [, minY] = lonLatToWorld([0, -90])

  assert.ok(Math.abs(maxY) < 1e-9)
  assert.ok(Math.abs(minY - 1) < 1e-9)
  assert.ok(MAX_LATITUDE < 90)
})

test('tile 0/0/0 covers the whole mercator world', () => {
  assert.deepEqual(tileToWorldRect(0, 0, 0), {
    minX: 0,
    minY: 0,
    maxX: 1,
    maxY: 1,
  })
})

test('tile rectangles split the world at zoom 2', () => {
  const rect = tileToWorldRect(2, 3, 1)

  assert.deepEqual(rect, {
    minX: 0.75,
    minY: 0.25,
    maxX: 1,
    maxY: 0.5,
  })
})
