import assert from 'node:assert/strict'
import test from 'node:test'
import * as api from '../src/core/tile.ts'

test('native read service selects the package in the URL path and isolates versions', () => {
  assert.equal(typeof api.packageTileUrl, 'function')
  assert.equal(api.packageTileUrl('/maps/v1', 'day', { z: 1, x: 0, y: 1 },
    { region: 'FR-A', version: 'a b' }), '/maps/v1/packages/FR-A/tiles/day/1/0/1.mvt?v=a+b')
})
