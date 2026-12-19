import assert from 'node:assert/strict'
import test from 'node:test'

import {
  lineWidthForFeature,
  resolveRoadClass,
  type LineStyleProperties,
} from '../src/style/line-style.ts'

function road(className: string): LineStyleProperties {
  return { class: className }
}

test('trunk and motorway widths follow the Organic Maps zoom table', () => {
  const expected = new Map([
    [6, 0.8],
    [7, 0.9],
    [8, 1.1],
    [9, 1.2],
    [10, 1.5],
    [11, 1.7],
    [12, 1.9],
    [13, 2.8],
    [14, 3.8],
  ])
  for (const className of ['motorway', 'trunk']) {
    for (const [zoom, width] of expected) {
      assert.equal(
        lineWidthForFeature('transportation', road(className), zoom),
        width,
        `${className} z${zoom}`,
      )
    }
  }
})

test('major and minor road widths change independently by zoom', () => {
  assert.equal(lineWidthForFeature('transportation', road('primary'), 9), 0.8)
  assert.equal(lineWidthForFeature('transportation', road('primary'), 14), 3.2)
  assert.equal(
    lineWidthForFeature('transportation', road('secondary'), 10),
    1.2,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('secondary'), 14),
    3.2,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('tertiary'), 11),
    0.8,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('tertiary'), 14),
    2.7,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('residential'), 12),
    0.7,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('residential'), 14),
    1.6,
  )
})

test('link roads use their own minimum zooms and widths', () => {
  assert.equal(
    lineWidthForFeature('transportation', road('motorway_link'), 10),
    0.8,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('primary_link'), 11),
    0.8,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('tertiary_link'), 14),
    1.8,
  )
})

test('OpenMapTiles minor and path subclasses use reference widths', () => {
  assert.equal(resolveRoadClass({ class: 'minor' }), 'unclassified')
  assert.equal(
    lineWidthForFeature('transportation', road('minor'), 14),
    2.7,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('pedestrian'), 14),
    1.6,
  )
  assert.equal(
    lineWidthForFeature('transportation', road('cycleway'), 14),
    1.1,
  )
  assert.equal(
    lineWidthForFeature(
      'transportation',
      { class: 'path', subclass: 'footway' },
      15,
    ),
    1.5,
  )
  assert.equal(
    lineWidthForFeature(
      'transportation',
      { class: 'path', subclass: 'steps' },
      15,
    ),
    2.4,
  )
  assert.equal(
    lineWidthForFeature(
      'transportation',
      { class: 'path', subclass: 'pedestrian' },
      14,
    ),
    1.6,
  )
})

test('non-road line layers keep a stable one-pixel base width', () => {
  assert.equal(lineWidthForFeature('boundary', {}, 9), 1)
  assert.equal(lineWidthForFeature('waterway', {}, 14), 1)
  assert.equal(lineWidthForFeature('railway', {}, 14), 1)
})

test('thematic route layers receive readable widths', () => {
  assert.equal(lineWidthForFeature('hiking_routes', {}, 14), 2)
  assert.equal(lineWidthForFeature('cycling_routes', {}, 14), 2)
  assert.equal(lineWidthForFeature('transit', {}, 14), 2.5)
})
