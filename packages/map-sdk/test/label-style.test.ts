import assert from 'node:assert/strict'
import test from 'node:test'

import {
  compositeLabelColor,
  labelPalette,
  type LabelTone,
} from '../src/text/label-style.ts'

function rgba(hex: string, alpha = 1): number[] {
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
    alpha,
  ]
}

function assertRgba(actual: readonly number[], expected: readonly number[]): void {
  actual.forEach((value, index) => {
    assert.ok(
      Math.abs(value - expected[index]) <= 0.002,
      `${index}: ${value} != ${expected[index]}`,
    )
  })
}

test('light label tones follow the Organic Maps label palette', () => {
  const expected: Record<LabelTone, [string, number]> = {
    country: ['#8C8C8C', 0.5],
    city: ['#666666', 0.8],
    district: ['#7F7F7F', 0.7],
    poi: ['#444444', 0.7],
    'road-major': ['#222222', 1],
    road: ['#333333', 0.9],
    'road-minor': ['#444444', 0.9],
  }
  for (const [tone, [text, haloAlpha]] of Object.entries(expected)) {
    const palette = labelPalette(tone as LabelTone, 'light')
    assertRgba(palette.text, rgba(text))
    assert.equal(palette.halo[3], haloAlpha)
  }
})

test('dark label tones keep reference contrast and halo families', () => {
  const expected: Record<LabelTone, { text: string; halo: string }> = {
    country: { text: '#5E5E5E', halo: '#060600' },
    city: { text: '#999999', halo: '#060600' },
    district: { text: '#6E6E6E', halo: '#060600' },
    poi: { text: '#A6A6A6', halo: '#060600' },
    'road-major': { text: '#A1A1A1', halo: '#060600' },
    road: { text: '#919191', halo: '#111100' },
    'road-minor': { text: '#808080', halo: '#111100' },
  }
  for (const [tone, colors] of Object.entries(expected)) {
    const palette = labelPalette(tone as LabelTone, 'dark')
    assertRgba(palette.text, rgba(colors.text))
    assertRgba(palette.halo.slice(0, 3), rgba(colors.halo).slice(0, 3))
  }
})

test('single-pass label compositing keeps halo under opaque text', () => {
  const result = compositeLabelColor(
    0.5,
    0.5,
    [1, 0, 0, 1],
    [0, 0, 1, 0.5],
  )
  assertRgba(result, [0.8, 0, 0.2, 0.625])
})

test('single-pass label compositing preserves an uncovered halo', () => {
  const result = compositeLabelColor(
    0,
    0.4,
    [1, 0, 0, 1],
    [0, 0, 1, 0.8],
  )
  assertRgba(result, [0, 0, 1, 0.32])
})
