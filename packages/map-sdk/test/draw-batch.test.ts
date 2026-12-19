import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildLineRun,
  coalesceDrawCommands,
  type DrawCommand,
} from '../src/webgl2/draw-batch.ts'

const POINTS = 0
const LINES = 3
const TRIANGLES = 4

function command(
  first: number,
  count: number,
  kind: DrawCommand['kind'],
  mode = kind === 'point'
    ? POINTS
    : kind === 'line'
      ? LINES
      : TRIANGLES,
): DrawCommand {
  return { first, count, kind, mode, drawables: 1 }
}

test('adjacent point commands merge into one draw call', () => {
  const merged = coalesceDrawCommands([
    command(0, 3, 'point'),
    command(3, 2, 'point'),
  ])
  assert.deepEqual(merged, [{
    first: 0,
    count: 5,
    kind: 'point',
    mode: POINTS,
    drawables: 2,
  }])
})

test('adjacent triangle commands merge without changing primitives', () => {
  const merged = coalesceDrawCommands([
    command(0, 6, 'polygon'),
    command(6, 9, 'polygon'),
  ])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].count, 15)
  assert.equal(merged[0].drawables, 2)
})

test('line strips never merge because separate rings must stay disconnected', () => {
  const merged = coalesceDrawCommands([
    command(0, 4, 'line'),
    command(4, 5, 'line'),
  ])
  assert.equal(merged.length, 2)
})

test('commands with a vertex gap or different mode stay separate', () => {
  const merged = coalesceDrawCommands([
    command(0, 3, 'point'),
    command(4, 3, 'point'),
    command(7, 6, 'polygon'),
  ])
  assert.equal(merged.length, 3)
})

test('coalescing preserves input order and does not mutate commands', () => {
  const input = [
    command(0, 6, 'polygon'),
    command(6, 3, 'point'),
    command(9, 3, 'point'),
  ]
  const merged = coalesceDrawCommands(input)
  assert.equal(merged.length, 2)
  assert.deepEqual(merged.map((item) => item.kind), ['polygon', 'point'])
  assert.equal(input[1].count, 3)
})

test('line run inserts a primitive restart between rings', () => {
  const run = buildLineRun([
    { first: 0, count: 3 },
    { first: 5, count: 2 },
  ])
  assert.deepEqual([...run.indices], [0, 1, 2, 0xFFFFFFFF, 5, 6])
  assert.equal(run.drawables, 2)
})

test('single line ring needs no restart index', () => {
  const run = buildLineRun([{ first: 4, count: 3 }])
  assert.deepEqual([...run.indices], [4, 5, 6])
  assert.equal(run.drawables, 1)
})

test('empty line run produces no indices', () => {
  const run = buildLineRun([])
  assert.equal(run.indices.length, 0)
  assert.equal(run.drawables, 0)
})
