import assert from 'node:assert/strict'
import test from 'node:test'

import {
  tileKey,
  tileUrl,
  validateTile,
  visibleTiles,
} from '../src/core/tile.ts'

test('tile URLs are vector tiles, never raster map images', () => {
  const url = tileUrl('/api/v1/map/tiles', 'default-light', {
    z: 4,
    x: 5,
    y: 6,
  })

  assert.equal(url, '/api/v1/map/tiles/default-light/4/5/6.mvt')
  assert.ok(!url.endsWith('.png'))
})

test('tile URLs carry the active region without changing the style contract', () => {
  const url = tileUrl(
    '/api/v1/map/tiles',
    'default-light',
    { z: 0, x: 0, y: 0 },
    { region: 'CN-BJ' },
  )

  assert.equal(
    url,
    '/api/v1/map/tiles/default-light/0/0/0.mvt?region=CN-BJ',
  )
})

test('tile URLs carry package version to isolate browser caches', () => {
  const url = tileUrl(
    '/api/v1/map/tiles',
    'default-light',
    { z: 0, x: 0, y: 0 },
    { region: 'AD', version: '2026.10.20-1' },
  )

  assert.equal(
    url,
    '/api/v1/map/tiles/default-light/0/0/0.mvt'
      + '?region=AD&v=2026.10.20-1',
  )
})

test('tile ids reject out-of-range coordinates', () => {
  assert.throws(() => validateTile({ z: 2, x: 4, y: 0 }), /x/)
  assert.throws(() => validateTile({ z: 2, x: 0, y: -1 }), /y/)
  assert.throws(() => validateTile({ z: 23, x: 0, y: 0 }), /zoom/)
  assert.equal(validateTile({ z: 2, x: 3, y: 3 }), true)
})

test('a one-pixel viewport at zoom zero selects the world tile', () => {
  const tiles = visibleTiles(
    {
      center: [0, 0],
      zoom: 0,
      bearing: 0,
      pitch: 0,
    },
    { width: 1, height: 1 },
  )

  assert.deepEqual(tiles, [{ z: 0, x: 0, y: 0 }])
  assert.equal(tileKey(tiles[0]), '0/0/0')
})
