import assert from 'node:assert/strict'
import test from 'node:test'

import { tileScreenTransform } from '../src/webgl2/vector-map.ts'

test('world tile at zoom zero fills the viewport', () => {
  const transform = tileScreenTransform(
    { z: 0, x: 0, y: 0 },
    { center: [0, 0], zoom: 0, bearing: 0, pitch: 0 },
    { width: 256, height: 256 },
  )

  assert.equal(transform.a, 256 / 4096)
  assert.ok(Math.abs(transform.b) < 1e-12)
  assert.ok(Math.abs(transform.c) < 1e-12)
  assert.ok(Math.abs(transform.d) < 1e-12)
  assert.equal(transform.e, 256 / 4096)
  assert.ok(Math.abs(transform.f) < 1e-12)
})

test('north-west tile at zoom one sits at the top-left of the world', () => {
  const transform = tileScreenTransform(
    { z: 1, x: 0, y: 0 },
    { center: [0, 0], zoom: 1, bearing: 0, pitch: 0 },
    { width: 256, height: 256 },
  )

  assert.equal(transform.a, 512 / (4096 * 2))
  assert.equal(transform.c, -128)
  assert.equal(transform.f, -128)
})

test('bearing rotates the tile transform around the viewport center', () => {
  const transform = tileScreenTransform(
    { z: 1, x: 0, y: 0 },
    { center: [0, 0], zoom: 1, bearing: 90, pitch: 0 },
    { width: 256, height: 256 },
  )

  assert.ok(Math.abs(transform.a) < 1e-12)
  assert.ok(Math.abs(transform.b + 512 / (4096 * 2)) < 1e-12)
  assert.ok(Math.abs(transform.d - 512 / (4096 * 2)) < 1e-12)
  assert.ok(Math.abs(transform.e) < 1e-12)
  assert.ok(Math.abs(transform.c - 384) < 1e-12)
  assert.ok(Math.abs(transform.f + 128) < 1e-12)
})
