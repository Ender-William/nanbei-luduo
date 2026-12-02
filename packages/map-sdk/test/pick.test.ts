import assert from 'node:assert/strict'
import test from 'node:test'

import { hitTestLayers } from '../src/core/pick.ts'
import type { VectorTileLayer } from '../src/core/vector-tile.ts'

const pointLayer: VectorTileLayer = {
  name: 'poi',
  extent: 4096,
  features: [{
    type: 'point',
    properties: { name: 'POI' },
    geometry: [[[100, 100]]],
  }],
}

test('point features hit within the screen-derived tolerance', () => {
  assert.equal(
    hitTestLayers([pointLayer], [105, 100], 10)?.properties.name,
    'POI',
  )
  assert.equal(hitTestLayers([pointLayer], [130, 100], 10), null)
})

test('line features hit near a segment but not far away', () => {
  const layer: VectorTileLayer = {
    name: 'transportation',
    extent: 4096,
    features: [{
      type: 'line',
      properties: { class: 'primary' },
      geometry: [[[0, 0], [100, 0]]],
    }],
  }
  assert.equal(hitTestLayers([layer], [50, 5], 6)?.layer, 'transportation')
  assert.equal(hitTestLayers([layer], [50, 20], 6), null)
})

test('polygon holes are not pickable', () => {
  const layer: VectorTileLayer = {
    name: 'water',
    extent: 4096,
    features: [{
      type: 'polygon',
      properties: { class: 'lake' },
      geometry: [
        [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]],
        [[40, 40], [60, 40], [60, 60], [40, 60], [40, 40]],
      ],
    }],
  }
  assert.equal(hitTestLayers([layer], [20, 20], 0)?.layer, 'water')
  assert.equal(hitTestLayers([layer], [50, 50], 0), null)
})

test('place points take priority over overlapping polygons', () => {
  const polygon: VectorTileLayer = {
    name: 'building',
    extent: 4096,
    features: [{
      type: 'polygon',
      properties: {},
      geometry: [[[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]],
    }],
  }
  const place: VectorTileLayer = {
    name: 'place',
    extent: 4096,
    features: [{
      type: 'point',
      properties: { name: 'Monaco' },
      geometry: [[[50, 50]]],
    }],
  }
  assert.equal(hitTestLayers([polygon, place], [50, 50], 2)?.layer, 'place')
})
