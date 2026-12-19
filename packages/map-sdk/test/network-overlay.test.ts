import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildNetworkTriangles,
  type NetworkEdge,
  type NetworkPoint,
} from '../src/core/network-overlay.ts'

const COLOR = [0.2, 0.4, 0.6, 0.8] as const

test('network edges become thick screen triangles with joins', () => {
  const edge: NetworkEdge = {
    coordinates: [[0, 0], [10, 0], [10, 10]],
    width: 2,
    color: COLOR,
  }
  const triangles = buildNetworkTriangles(
    [edge],
    [],
    (lon, lat) => [lon, lat],
    { width: 100, height: 100 },
  )

  assert.ok(triangles.length >= 6)
  assert.deepEqual(triangles[0].color, COLOR)
  assert.equal(triangles[0].points.length, 3)
})

test('network points support fill and stroke circles', () => {
  const points: NetworkPoint[] = [{
    lon: 10,
    lat: 10,
    radius: 5,
    fill: COLOR,
    stroke: [1, 1, 1, 1],
    strokeWidth: 1,
  }]
  const triangles = buildNetworkTriangles(
    [],
    points,
    (lon, lat) => [lon, lat],
  )

  assert.equal(triangles.length, 32)
  assert.deepEqual(triangles[0].color, [1, 1, 1, 1])
  assert.deepEqual(triangles[16].color, COLOR)
})

test('offscreen network segments and points are skipped', () => {
  const edges: NetworkEdge[] = [{
    coordinates: [[200, 200], [210, 210]],
    width: 2,
    color: COLOR,
  }]
  const points: NetworkPoint[] = [{
    lon: 200,
    lat: 200,
    radius: 5,
    fill: COLOR,
  }]
  const triangles = buildNetworkTriangles(
    edges,
    points,
    (lon, lat) => [lon, lat],
    { width: 100, height: 100, margin: 0 },
  )

  assert.equal(triangles.length, 0)
})
