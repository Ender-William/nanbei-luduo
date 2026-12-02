import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computePixelRatio,
  MAX_CANVAS_DIMENSION,
  shouldEnableAntialias,
} from '../src/core/viewport.ts'

test('normal viewport keeps the device pixel ratio', () => {
  assert.equal(computePixelRatio(1920, 1080, 2), 2)
})

test('ultra-wide viewport is capped to the shared canvas dimension', () => {
  const ratio = computePixelRatio(5020, 2560, 1)
  assert.ok(ratio < 1)
  assert.equal(Math.round(5020 * ratio), 4096)
  assert.ok(Math.round(2560 * ratio) <= 4096)
})

test('retina laptop canvas is capped by its long edge', () => {
  const ratio = computePixelRatio(2560, 1440, 2)
  assert.equal(ratio, MAX_CANVAS_DIMENSION / 2560)
  assert.equal(Math.round(2560 * ratio), 4096)
})

test('degenerate inputs stay positive', () => {
  assert.ok(computePixelRatio(0, 0, 0) > 0)
})

test('4K canvases disable multisampling to protect the frame budget', () => {
  assert.equal(shouldEnableAntialias(3840, 2160, 1), false)
  assert.equal(shouldEnableAntialias(1920, 1080, 2), false)
})

test('smaller canvases retain multisampling', () => {
  assert.equal(shouldEnableAntialias(1920, 1080, 1), true)
  assert.equal(shouldEnableAntialias(1440, 900, 2), true)
})
