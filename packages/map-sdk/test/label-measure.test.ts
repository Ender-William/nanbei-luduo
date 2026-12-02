import assert from 'node:assert/strict'
import { test } from 'node:test'

import { measureScaledLabel } from '../src/text/label-measure.ts'

const measureBase = (text: string) => text.length * 10

test('scaled label measurement expands the rendered width', () => {
  assert.equal(measureScaledLabel('Monaco', 1.5, measureBase), 90)
})

test('invalid scales fall back to one and valid scales are clamped', () => {
  assert.equal(measureScaledLabel('Nice', Number.NaN, measureBase), 40)
  assert.equal(measureScaledLabel('Nice', 0, measureBase), 30)
})
