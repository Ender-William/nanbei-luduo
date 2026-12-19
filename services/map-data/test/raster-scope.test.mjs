import assert from 'node:assert/strict'
import test from 'node:test'

import { findRasterBoundaryViolations } from '../scripts/raster-boundary.mjs'

test('receiving a terrain DEM never exempts a separate base-map image route', () => {
  const files = {
    'server.mjs': [
      "function sendTerrainTile() { return '/terrain/1/2/3.png' }",
      "const contentType = 'image/png'",
      "const map = '/tiles/0/0/0.png'",
      "const mime = 'image/webp'",
    ].join('\n'),
    'store.mjs': [
      "const format = 'dem-rgb'",
      "const terrain = 'image/png'",
      "const other = 'image/png'",
    ].join('\n'),
  }
  const violations = findRasterBoundaryViolations({ packageJson: '{}', files }).join('\n')
  assert.match(violations, /server\.mjs.*\.png/)
  assert.match(violations, /server\.mjs.*image\/webp/)
  assert.match(violations, /store\.mjs.*image\/png/)
})
