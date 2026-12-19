import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSearchHighlightCollection,
  projectSearchHighlights,
} from '../src/core/search-highlights.ts'

test('search highlights keep valid points and mark only the active result', () => {
  const collection = buildSearchHighlightCollection([
    { id: 'monaco', lon: 7.42, lat: 43.73, label: 'Monaco', region: 'MC' },
    { id: 'encamp', lon: 1.58, lat: 42.53, label: 'Encamp', region: 'AD' },
    { id: 'invalid', lon: Number.NaN, lat: 42.5, label: 'Invalid' },
  ], 'encamp')

  assert.equal(collection.features.length, 2)
  assert.deepEqual(
    collection.features.map((feature) => feature.geometry.coordinates),
    [[7.42, 43.73], [1.58, 42.53]],
  )
  assert.equal(collection.features[0].properties.active, false)
  assert.equal(collection.features[1].properties.active, true)
  assert.equal(collection.features[1].properties.label, 'Encamp')
  assert.equal(collection.features[1].properties.region, 'AD')
})

test('search highlights drop duplicate ids and do not mutate input', () => {
  const input = [
    { id: 'same', lon: 7.42, lat: 43.73, label: 'First' },
    { id: 'same', lon: 7.43, lat: 43.74, label: 'Second' },
  ]

  const collection = buildSearchHighlightCollection(input)

  assert.equal(collection.features.length, 1)
  assert.equal(collection.features[0].properties.label, 'First')
  assert.equal(collection.features[0].properties.active, false)
  assert.equal(input.length, 2)
})

test('projectSearchHighlights projects, marks active and clips viewport', () => {
  const projected = projectSearchHighlights(
    [
      { id: 'inside', lon: 7.42, lat: 43.73 },
      { id: 'outside', lon: 1.58, lat: 42.53 },
      { id: 'active', lon: 6.1, lat: 49.6 },
    ],
    'active',
    (lon, lat) => {
      if (lon < 2) return [900, 600] as const
      return [lon * 10, lat * 10] as const
    },
    { width: 800, height: 600, margin: 0 },
  )

  assert.equal(projected.length, 2)
  assert.equal(projected[0].id, 'inside')
  assert.equal(projected[0].active, false)
  assert.ok(Math.abs(projected[0].x - 74.2) < 1e-9)
  assert.equal(projected[1].id, 'active')
  assert.equal(projected[1].active, true)
  assert.deepEqual(
    { x: projected[1].x, y: projected[1].y },
    { x: 61, y: 496 },
  )
})

test('projectSearchHighlights drops invalid projections and keeps edge points', () => {
  const projected = projectSearchHighlights(
    [
      { id: 'bad', lon: 8, lat: 43 },
      { id: 'edge', lon: 7, lat: 43 },
    ],
    null,
    (lon) => {
      if (lon === 8) return null
      return lon === 7 ? [800, 600] as const : [0, 0] as const
    },
    { width: 800, height: 600, margin: 0 },
  )

  assert.deepEqual(projected, [
    { id: 'edge', x: 800, y: 600, active: false },
  ])
})
