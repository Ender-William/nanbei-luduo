import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  compareBaseLayerOrder,
  shouldRenderBaseGeometry,
} from '../src/style/feature-visibility.ts'

test('label and icon source layers do not draw duplicate geometry', () => {
  assert.equal(shouldRenderBaseGeometry('place', feature('point'), 9), false)
  assert.equal(shouldRenderBaseGeometry('poi', feature('point'), 14), false)
  assert.equal(
    shouldRenderBaseGeometry('transportation_name', feature('line'), 14),
    false,
  )
  assert.equal(shouldRenderBaseGeometry('water_name', feature('point'), 14), false)
  assert.equal(
    shouldRenderBaseGeometry('transportation', feature('line'), 14),
    true,
  )
  assert.equal(shouldRenderBaseGeometry('water', feature('polygon'), 9), true)
})

test('house-number and aerodrome-label sources never draw raw points', () => {
  assert.equal(
    shouldRenderBaseGeometry('housenumber', feature('point'), 14),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry('aerodrome_label', feature('point'), 14),
    false,
  )
})

test('boundary layer follows Organic Maps administrative zoom levels', () => {
  assert.equal(
    shouldRenderBaseGeometry(
      'boundary',
      feature('line', { admin_level: 2, maritime: 0 }),
      9,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'boundary',
      feature('line', { admin_level: 4, maritime: 0 }),
      9,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'boundary',
      feature('line', { admin_level: 2, maritime: 1 }),
      9,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'boundary',
      feature('line', { admin_level: 6, maritime: 0 }),
      12,
    ),
    true,
  )
})

test('transportation classes follow the reference minimum zooms', () => {
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'primary' }),
      9,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'secondary' }),
      9,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'secondary' }),
      10,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'residential' }),
      11,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'residential' }),
      12,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'motorway_link' }),
      10,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'primary_link' }),
      11,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'tertiary_link' }),
      14,
    ),
    true,
  )
})

test('OpenMapTiles path subclasses use Organic Maps zoom gates', () => {
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'path', subclass: 'footway' }),
      14,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'path', subclass: 'footway' }),
      15,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'path' }),
      13,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'path' }),
      14,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'transportation',
      feature('line', { class: 'path', subclass: 'pedestrian' }),
      13,
    ),
    true,
  )
})

test('building and landuse polygons follow Organic Maps zoom gates', () => {
  assert.equal(
    shouldRenderBaseGeometry('building', feature('polygon'), 13),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry('building', feature('polygon'), 14),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'landuse',
      feature('polygon', { class: 'school' }),
      14,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'landuse',
      feature('polygon', { class: 'school' }),
      15,
    ),
    true,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'landuse',
      feature('polygon', { class: 'playground' }),
      15,
    ),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry(
      'landuse',
      feature('polygon', { class: 'playground' }),
      16,
    ),
    true,
  )
})

test('flowerbed landcover starts at zoom sixteen', () => {
  const flowerbed = feature('polygon', {
    class: 'grass',
    subclass: 'flowerbed',
  })
  assert.equal(
    shouldRenderBaseGeometry('landcover', flowerbed, 15),
    false,
  )
  assert.equal(
    shouldRenderBaseGeometry('landcover', flowerbed, 16),
    true,
  )
})

test('land cover and land use draw below buildings and roads', () => {
  assert.ok(compareBaseLayerOrder('landcover', 'landuse') < 0)
  assert.ok(compareBaseLayerOrder('landuse', 'building') < 0)
  assert.ok(compareBaseLayerOrder('building', 'transportation') < 0)
  assert.equal(compareBaseLayerOrder('building', 'building'), 0)
})

function feature(
  type: 'point' | 'line' | 'polygon',
  properties: Record<string, string | number | boolean> = {},
) {
  return {
    id: 1,
    type,
    geometry: [],
    properties,
  } as const
}
