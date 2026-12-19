import assert from 'node:assert/strict'
import test from 'node:test'

import { rotateAround } from '../src/text/label-rotation.ts'

test('label vertices rotate clockwise around the label center', () => {
  const result = rotateAround([110, 100], [100, 100], 90)
  assert.ok(Math.abs(result[0] - 100) < 1e-9)
  assert.ok(Math.abs(result[1] - 110) < 1e-9)
})
