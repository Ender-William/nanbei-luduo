import assert from 'node:assert/strict'
import test from 'node:test'

import { buildTerrainMesh } from '../src/core/terrain-mesh.ts'

test('terrain mesh turns a square height grid into indexed triangles', () => {
  const mesh = buildTerrainMesh(new Float32Array([0, 10, 20, 30]))

  assert.equal(mesh.width, 2)
  assert.equal(mesh.height, 2)
  assert.equal(mesh.vertices.length, 12)
  assert.deepEqual(Array.from(mesh.indices), [0, 1, 2, 1, 3, 2])
  assert.deepEqual(Array.from(mesh.elevations), [0, 10, 20, 30])
})

test('terrain mesh rejects non-square grids', () => {
  assert.throws(
    () => buildTerrainMesh(new Float32Array([0, 1, 2])),
    /terrain/,
  )
})

test('terrain mesh handles a production-sized grid without argument spreading', () => {
  const mesh = buildTerrainMesh(new Float32Array(256 * 256))

  assert.equal(mesh.width, 256)
  assert.equal(mesh.minElevation, 0)
  assert.equal(mesh.maxElevation, 0)
})
