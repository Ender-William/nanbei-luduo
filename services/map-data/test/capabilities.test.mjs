import assert from 'node:assert/strict'
import test from 'node:test'

import {
  manifestLayers,
  normalizeManifestCapabilities,
} from '../capabilities.mjs'

test('legacy manifests receive base capability defaults', () => {
  const manifest = normalizeManifestCapabilities({
    style_profile: 'default-light',
  })

  assert.deepEqual(manifest.style_profiles, ['default', 'vehicle', 'outdoors'])
  assert.deepEqual(manifest.vector_layers, ['base'])
  assert.deepEqual(manifest.terrain, { enabled: false })
})

test('capabilities preserve supported layer and terrain metadata', () => {
  const manifest = normalizeManifestCapabilities({
    style_profile: 'default-light',
    style_profiles: ['default', 'outdoors', 'hiking', 'cycling', 'subway'],
    vector_layers: ['base', 'hiking_routes', 'cycling_routes', 'transit'],
    terrain: {
      enabled: true,
      format: 'float32',
      tile_path: '/v1/packages/demo/terrain/{z}/{x}/{y}.dem',
      min_zoom: 8,
      max_zoom: 14,
    },
  })

  assert.deepEqual(manifest.style_profiles, [
    'default', 'outdoors', 'hiking', 'cycling', 'subway',
  ])
  assert.deepEqual(manifest.vector_layers, [
    'base', 'hiking_routes', 'cycling_routes', 'transit',
  ])
  assert.deepEqual(manifest.terrain, {
    enabled: true,
    format: 'float32',
    tile_path: '/v1/packages/demo/terrain/{z}/{x}/{y}.dem',
    min_zoom: 8,
    max_zoom: 14,
  })
})

test('invalid capability names and terrain ranges are rejected', () => {
  assert.throws(
    () => normalizeManifestCapabilities({
      style_profile: 'default-light',
      vector_layers: ['base', 'invalid layer'],
    }),
    /vector_layers/,
  )
  assert.throws(
    () => normalizeManifestCapabilities({
      style_profile: 'default-light',
      terrain: {
        enabled: true,
        format: 'float32',
        tile_path: '/terrain/{z}/{x}/{y}.dem',
        min_zoom: 14,
        max_zoom: 8,
      },
    }),
    /terrain/,
  )
  assert.throws(
    () => normalizeManifestCapabilities({
      style_profile: 'default-light',
      terrain: {
        enabled: true,
        format: 'dem-rgb',
        tile_path: '/v1/packages/demo/terrain/{z}/{x}/{y}.dem',
        min_zoom: 8,
        max_zoom: 14,
      },
    }),
    /terrain/,
  )
})

test('layer descriptors expose backend data requirements', () => {
  const layers = manifestLayers({
    vector_layers: ['base', 'hiking_routes', 'transit'],
  })

  assert.deepEqual(layers, [
    {
      id: 'base',
      label: '基础底图',
      source: 'mvt',
      required_properties: [],
    },
    {
      id: 'hiking_routes',
      label: '徒步路线',
      source: 'mvt',
      required_properties: [
        'route', 'network', 'ref', 'sac_scale', 'surface', 'foot',
      ],
    },
    {
      id: 'transit',
      label: '公共交通',
      source: 'mvt',
      required_properties: [
        'route', 'network', 'ref', 'colour', 'operator', 'station',
      ],
    },
  ])
})
