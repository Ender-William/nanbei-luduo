import assert from 'node:assert/strict'
import test from 'node:test'

import {
  STROKE_FLOATS_PER_VERTEX,
  appendLineStroke,
} from '../src/style/line-geometry.ts'

const COLOR = [1, 0.45, 0.15, 0.7] as const

test('a polyline becomes screen-space stroke triangles with joins', () => {
  const output: number[] = []
  const triangles = appendLineStroke(
    output,
    [[0, 0], [100, 0], [100, 100]],
    1.5,
    COLOR,
  )
  assert.equal(triangles, 12)
  assert.equal(
    output.length,
    triangles * 3 * STROKE_FLOATS_PER_VERTEX,
  )
})

test('stroke vertices keep color and a unit normal for the first segment', () => {
  const output: number[] = []
  appendLineStroke(output, [[0, 0], [100, 0]], 2, COLOR)
  const vertices = Array.from(
    { length: output.length / STROKE_FLOATS_PER_VERTEX },
    (_, index) => {
      const offset = index * STROKE_FLOATS_PER_VERTEX
      return output.slice(offset, offset + STROKE_FLOATS_PER_VERTEX)
    },
  )
  assert.equal(vertices.length, 6)
  for (const vertex of vertices) {
    assert.deepEqual(vertex.slice(2, 6), COLOR)
    assert.equal(vertex[8], 1)
    assert.ok(Math.abs(Math.hypot(vertex[6], vertex[7]) - 1) < 1e-9)
  }
})

test('invalid or duplicate points do not emit degenerate triangles', () => {
  const output: number[] = []
  const triangles = appendLineStroke(
    output,
    [[0, 0], [0, 0], [Number.NaN, 2]],
    1,
    COLOR,
  )
  assert.equal(triangles, 0)
  assert.equal(output.length, 0)
})
