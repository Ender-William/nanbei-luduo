import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildScreenFillTriangles,
  type GeoFillCollection,
} from '../src/core/geo-fill.ts'

const COLOR = [0.2, 0.4, 0.6, 0.5] as const

function collection(
  geometry: GeoFillCollection['features'][number]['geometry'],
): GeoFillCollection {
  return {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', geometry, properties: {} }],
  }
}

test('polygon fills are triangulated in screen space', () => {
  const triangles = buildScreenFillTriangles(
    collection({
      type: 'Polygon',
      coordinates: [[
        [0, 0], [10, 0], [10, 10], [0, 10], [0, 0],
      ]],
    }),
    (lon, lat) => [lon, lat],
    () => COLOR,
    { width: 100, height: 100 },
  )

  assert.equal(triangles.length, 2)
  assert.deepEqual(triangles[0].color, COLOR)
  assert.equal(triangles[0].points.length, 3)
})

test('polygon holes and multipolygons keep all parts', () => {
  const hole = buildScreenFillTriangles(
    collection({
      type: 'Polygon',
      coordinates: [
        [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
        [[3, 3], [7, 3], [7, 7], [3, 7], [3, 3]],
      ],
    }),
    (lon, lat) => [lon, lat],
    () => COLOR,
  )
  assert.ok(hole.length > 2, `expected hole triangulation, got ${hole.length}`)

  const multi = buildScreenFillTriangles(
    collection({
      type: 'MultiPolygon',
      coordinates: [
        [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]],
        [[[6, 6], [10, 6], [10, 10], [6, 10], [6, 6]]],
      ],
    }),
    (lon, lat) => [lon, lat],
    () => COLOR,
  )
  assert.equal(multi.length, 4)
})

test('invalid or offscreen fills are skipped', () => {
  const offscreen = buildScreenFillTriangles(
    collection({
      type: 'Polygon',
      coordinates: [[[200, 200], [210, 200], [210, 210], [200, 210]]],
    }),
    (lon, lat) => [lon, lat],
    () => COLOR,
    { width: 100, height: 100, margin: 0 },
  )
  assert.equal(offscreen.length, 0)

  const noColor = buildScreenFillTriangles(
    collection({
      type: 'Polygon',
      coordinates: [[[0, 0], [10, 0], [10, 10]]],
    }),
    (lon, lat) => [lon, lat],
    () => null,
  )
  assert.equal(noColor.length, 0)

  const unsupported = buildScreenFillTriangles(
    collection({ type: 'LineString', coordinates: [[0, 0], [1, 1]] }),
    (lon, lat) => [lon, lat],
    () => COLOR,
  )
  assert.equal(unsupported.length, 0)
})
