import assert from 'node:assert/strict'
import test from 'node:test'

import {
  canLayOutGlyphsAlongPath,
  glyphsAlongLabelPath,
  labelPathBounds,
  labelPathLength,
  orientPathForReading,
  sampleLabelPath,
} from '../src/text/path-label.ts'

const cornerPath = [
  { x: 0, y: 0 },
  { x: 30, y: 0 },
  { x: 30, y: 40 },
]

test('path length and readable tangent sampling follow the polyline', () => {
  assert.equal(labelPathLength(cornerPath), 70)
  assert.deepEqual(sampleLabelPath(cornerPath, -10), {
    x: 0,
    y: 0,
    angle: 0,
    distance: 0,
  })
  assert.deepEqual(sampleLabelPath(cornerPath, 35), {
    x: 30,
    y: 5,
    angle: 90,
    distance: 35,
  })
  assert.ok(Math.abs((sampleLabelPath(cornerPath, 80)?.distance ?? 0) - 70)
    < 1e-9)
})

test('path bounds cover only the centered label strip', () => {
  assert.deepEqual(labelPathBounds(cornerPath, 40, 10), {
    left: 15,
    top: -5,
    width: 20,
    height: 30,
  })
  assert.equal(labelPathBounds(cornerPath, 80, 10), null)
})

test('glyph centers sample both tangent directions along a curve', () => {
  const anchors = glyphsAlongLabelPath(cornerPath, [0, 10, 20], 30)
  assert.deepEqual(
    anchors.map((anchor) => ({
      x: anchor.x,
      y: anchor.y,
      angle: anchor.angle,
    })),
    [
      { x: 20, y: 0, angle: 0 },
      { x: 30, y: 0, angle: 0 },
      { x: 30, y: 10, angle: 90 },
    ],
  )
})

test('a path shorter than the label produces no glyph anchors', () => {
  assert.deepEqual(glyphsAlongLabelPath(cornerPath, [0, 10], 80), [])
})

test('curved glyph layout is limited to scripts that do not require shaping', () => {
  assert.equal(canLayOutGlyphsAlongPath('Boulevard'), true)
  assert.equal(canLayOutGlyphsAlongPath('摩纳哥'), true)
  assert.equal(canLayOutGlyphsAlongPath('A\u0301V'), false)
  assert.equal(canLayOutGlyphsAlongPath('\u0627\u0644\u0639\u0631\u0628\u064a\u0629'), false)
  assert.equal(canLayOutGlyphsAlongPath('\u0939\u093f\u0928\u094d\u0926\u0940'), false)
})

test('right-to-left paths are reversed before text is laid out', () => {
  const reversed = orientPathForReading([
    { x: 200, y: 100 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ])
  assert.deepEqual(reversed, [
    { x: 0, y: 100 },
    { x: 100, y: 100 },
    { x: 200, y: 100 },
  ])
  assert.deepEqual(
    orientPathForReading(cornerPath),
    cornerPath,
  )
})
