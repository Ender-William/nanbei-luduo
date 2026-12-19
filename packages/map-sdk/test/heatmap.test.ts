import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clampWeight,
  resolveHeatmapOptions,
} from '../src/core/heatmap.ts'

test('heatmap defaults are renderable', () => {
  const options = resolveHeatmapOptions()
  assert.equal(options.radius, 32)
  assert.equal(options.maxOpacity, 0.72)
  assert.equal(options.intensity, 1)
  assert.equal(options.resolution, 0.5)
})

test('heatmap options are clamped to safe ranges', () => {
  const options = resolveHeatmapOptions({
    radius: 999,
    maxOpacity: -1,
    intensity: 0,
    resolution: 4,
  })
  assert.equal(options.radius, 160)
  assert.equal(options.maxOpacity, 0.05)
  assert.equal(options.intensity, 0.1)
  assert.equal(options.resolution, 1)
})

test('invalid heatmap options fall back to defaults', () => {
  const options = resolveHeatmapOptions({
    radius: Number.NaN,
    maxOpacity: Number.POSITIVE_INFINITY,
  })
  assert.equal(options.radius, 4)
  assert.equal(options.maxOpacity, 0.05)
})

test('heatmap weights are bounded and finite', () => {
  assert.equal(clampWeight(undefined), 1)
  assert.equal(clampWeight(Number.NaN), 1)
  assert.equal(clampWeight(-2), 0)
  assert.equal(clampWeight(9), 4)
  assert.equal(clampWeight(0.5), 0.5)
})
