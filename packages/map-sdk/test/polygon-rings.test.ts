import assert from 'node:assert/strict'
import { test } from 'node:test'

import { groupPolygonRings } from '../src/core/polygon-rings.ts'

const NEGATIVE_OUTER_A = [
  [0, 0],
  [0, 10],
  [10, 10],
  [10, 0],
] as const
const POSITIVE_HOLE_A = [
  [2, 2],
  [8, 2],
  [8, 8],
  [2, 8],
] as const
const NEGATIVE_OUTER_B = [
  [20, 0],
  [20, 10],
  [30, 10],
  [30, 0],
] as const

test('polygon ring grouping follows the first ring winding', () => {
  assert.deepEqual(
    groupPolygonRings([
      [...NEGATIVE_OUTER_A],
      [...POSITIVE_HOLE_A],
      [...NEGATIVE_OUTER_B],
    ]),
    [
      [[...NEGATIVE_OUTER_A], [...POSITIVE_HOLE_A]],
      [[...NEGATIVE_OUTER_B]],
    ],
  )
})

test('polygon ring grouping keeps positive outer rings as polygons', () => {
  const positiveOuter = [...NEGATIVE_OUTER_A].reverse()
  const negativeHole = [...POSITIVE_HOLE_A].reverse()
  assert.deepEqual(
    groupPolygonRings([positiveOuter, negativeHole]),
    [[positiveOuter, negativeHole]],
  )
})

test('degenerate rings are ignored', () => {
  assert.deepEqual(
    groupPolygonRings([
      [[0, 0], [1, 1]],
      [...NEGATIVE_OUTER_A],
    ]),
    [[[...NEGATIVE_OUTER_A]]],
  )
})
