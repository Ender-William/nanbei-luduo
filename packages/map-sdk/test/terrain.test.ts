import assert from 'node:assert/strict'
import test from 'node:test'

import {
  decodeDemRgbTerrain,
  decodeFloat32Terrain,
  terrainTileUrl,
} from '../src/core/terrain.ts'

test('terrain URL keeps package version isolated', () => {
  assert.equal(
    terrainTileUrl(
      '/v1',
      'FR_PACA',
      { z: 8, x: 130, y: 95 },
      'float32',
      '2026.10.21',
    ),
    '/v1/packages/FR_PACA/terrain/8/130/95.dem?v=2026.10.21',
  )
})

test('terrain URL follows the manifest route when it is absolute', () => {
  assert.equal(
    terrainTileUrl(
      'http://127.0.0.1:8081/v1',
      'FR_PACA',
      { z: 8, x: 130, y: 95 },
      'dem-rgb',
      '2026.10.21',
      '/v1/packages/FR_PACA/terrain/{z}/{x}/{y}.png',
    ),
    'http://127.0.0.1:8081/v1/packages/FR_PACA/terrain/8/130/95.png?v=2026.10.21',
  )
})

test('float32 terrain decoder reads little-endian elevations', () => {
  const values = new Float32Array([0, 12.5, -4])
  const decoded = decodeFloat32Terrain(
    new Uint8Array(values.buffer),
  )
  assert.deepEqual(Array.from(decoded), [0, 12.5, -4])
})

test('float32 terrain decoder rejects malformed payloads', () => {
  assert.throws(
    () => decodeFloat32Terrain(new Uint8Array([0, 1, 2])),
    /terrain/,
  )
})

test('terrain RGB decoder follows Mapbox Terrain-RGB elevation encoding', () => {
  const decoded = decodeDemRgbTerrain(new Uint8Array([
    0, 0, 0, 255,
    1, 0, 0, 255,
  ]))

  assert.equal(decoded[0], -10000)
  assert.ok(Math.abs(decoded[1] + 3446.4) < 0.001)
})
