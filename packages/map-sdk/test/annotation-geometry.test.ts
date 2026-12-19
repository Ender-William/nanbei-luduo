import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  geometryBounds,
  geometryIntersectsBounds,
  replaceGeometryCoordinate,
  translateGeometry,
} from '../src/core/annotation-geometry.ts'

const BOX = [7.4, 43.7, 7.5, 43.8] as const

test('point intersects only when inside box', () => {
  assert.equal(geometryIntersectsBounds({
    type: 'Point',
    coordinates: [7.45, 43.75],
  }, BOX), true)
  assert.equal(geometryIntersectsBounds({
    type: 'Point',
    coordinates: [8, 44],
  }, BOX), false)
})

test('line crossing box matches although endpoints are outside', () => {
  const geometry = {
    type: 'LineString',
    coordinates: [[7.3, 43.6], [7.6, 43.9]],
  } as const

  assert.equal(geometryIntersectsBounds(geometry, BOX), true)
  assert.deepEqual(geometryBounds(geometry), [7.3, 43.6, 7.6, 43.9])
})

test('polygon containing the whole box matches by interior point', () => {
  const geometry = {
    type: 'Polygon',
    coordinates: [[
      [7.0, 43.0],
      [8.0, 43.0],
      [8.0, 44.0],
      [7.0, 44.0],
      [7.0, 43.0],
    ]],
  } as const

  assert.equal(geometryIntersectsBounds(geometry, BOX), true)
})

test('polygon outside box does not match', () => {
  assert.equal(geometryIntersectsBounds({
    type: 'Polygon',
    coordinates: [[
      [10, 50],
      [11, 50],
      [11, 51],
      [10, 51],
      [10, 50],
    ]],
  }, BOX), false)
})

test('translateGeometry shifts points, lines and polygons without mutation', () => {
  const point = { type: 'Point', coordinates: [116.39, 39.9] }
  const line = {
    type: 'LineString',
    coordinates: [[116.39, 39.9], [116.4, 39.91]],
  }
  const polygon = {
    type: 'Polygon',
    coordinates: [
      [[116.39, 39.9], [116.4, 39.9], [116.4, 39.91], [116.39, 39.9]],
    ],
  }

  const movedPoint = translateGeometry(point, 0.01, -0.02).coordinates as number[]
  assert.ok(Math.abs(movedPoint[0] - 116.4) < 1e-12)
  assert.ok(Math.abs(movedPoint[1] - 39.88) < 1e-12)
  const movedLine = translateGeometry(line, 0.01, 0).coordinates as
    number[][]
  assert.ok(Math.abs(movedLine[0][0] - 116.4) < 1e-12)
  assert.ok(Math.abs(movedLine[1][0] - 116.41) < 1e-12)
  const movedPolygon = translateGeometry(polygon, -0.01, 0).coordinates as
    number[][][]
  assert.ok(Math.abs(movedPolygon[0][0][0] - 116.38) < 1e-12)
  assert.deepEqual(point.coordinates, [116.39, 39.9])
  assert.deepEqual(line.coordinates[0], [116.39, 39.9])
})

test('replaceGeometryCoordinate updates a line or polygon vertex copy', () => {
  const line = {
    type: 'LineString',
    coordinates: [[116.39, 39.9], [116.4, 39.91]],
  }
  const polygon = {
    type: 'Polygon',
    coordinates: [
      [[116.39, 39.9], [116.4, 39.9], [116.4, 39.91], [116.39, 39.9]],
    ],
  }

  const nextLine = replaceGeometryCoordinate(
    line,
    [1],
    [116.5, 39.95],
  ) as { coordinates: number[][] }
  assert.deepEqual(nextLine.coordinates[1], [116.5, 39.95])
  assert.deepEqual(line.coordinates[1], [116.4, 39.91])

  const nextPolygon = replaceGeometryCoordinate(
    polygon,
    [0, 2],
    [116.45, 39.93],
  ) as { coordinates: number[][][] }
  assert.deepEqual(nextPolygon.coordinates[0][2], [116.45, 39.93])
  assert.deepEqual(polygon.coordinates[0][2], [116.4, 39.91])
})
