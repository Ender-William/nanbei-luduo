import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_MAP_LAYER_VISIBILITY,
  filterVectorTileLayers,
  normalizeMapLayerVisibility,
} from '../src/style/layer-mode.ts'

test('map layer visibility defaults to enabled base and disabled optional layers', () => {
  assert.deepEqual(
    normalizeMapLayerVisibility(),
    DEFAULT_MAP_LAYER_VISIBILITY,
  )
})

test('layer filtering hides optional route and transit data without touching base data', () => {
  const layers = filterVectorTileLayers([
    { name: 'base', extent: 4096, features: [] },
    {
      name: 'hiking_routes',
      extent: 4096,
      features: [{
        type: 'line',
        properties: { route: 'hiking' },
        geometry: [[[1, 1], [2, 2]]],
      }],
    },
    {
      name: 'railway',
      extent: 4096,
      features: [{
        type: 'line',
        properties: { subclass: 'subway' },
        geometry: [[[3, 3], [4, 4]]],
      }],
    },
  ], {
    hiking: false,
    cycling: true,
    subway: false,
  })

  assert.deepEqual(layers.map(layer => layer.name), ['base', 'railway'])
  assert.equal(layers[1].features.length, 0)
})
