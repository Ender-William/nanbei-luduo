import assert from 'node:assert/strict'
import test from 'node:test'

import { buildTerrainVectorLayer } from '../src/core/terrain-layer.ts'
import { buildTerrainMesh } from '../src/core/terrain-mesh.ts'

test('terrain vector layer projects elevation into pitched tile geometry', () => {
  const mesh = buildTerrainMesh(new Float32Array([0, 10, 20, 30]))
  const layer = buildTerrainVectorLayer(mesh, 45)

  assert.equal(layer.name, 'terrain')
  assert.equal(layer.features.length, 2)
  assert.ok(layer.features[1].geometry[0][1][1] < layer.features[0].geometry[0][2][1])
  assert.ok(Number(layer.features[0].properties.shade) >= 0)
})
