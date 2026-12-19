import assert from 'node:assert/strict'
import test from 'node:test'

import {
  findRasterBoundaryViolations,
} from '../scripts/raster-boundary.mjs'

const CLEAN_PACKAGE = JSON.stringify({
  dependencies: {
    '@mapbox/vector-tile': '^3.0.0',
    pbf: '^5.1.2',
  },
})
const CLEAN_SERVER = `
const MVT = 'application/vnd.mapbox-vector-tile'
const SVG = 'image/svg+xml'
const WOFF2 = 'font/woff2'
const route = /^\\/tiles\\/(\\d+)\\/(\\d+)\\/(\\d+)\\.mvt$/
`

test('raster boundary accepts vector, SVG icon and WOFF2 font resources', () => {
  assert.deepEqual(findRasterBoundaryViolations({
    packageJson: CLEAN_PACKAGE,
    files: { 'server.mjs': CLEAN_SERVER },
  }), [])
})

test('raster boundary rejects server-side image rendering dependencies', () => {
  const violations = findRasterBoundaryViolations({
    packageJson: JSON.stringify({
      dependencies: { sharp: '^0.34.0' },
    }),
    files: { 'server.mjs': CLEAN_SERVER },
  })

  assert.match(violations.join('\n'), /sharp/)
})

test('raster boundary rejects map image content types and tile extensions', () => {
  const violations = findRasterBoundaryViolations({
    packageJson: CLEAN_PACKAGE,
    files: {
      'server.mjs': CLEAN_SERVER
        + "\nconst bad = 'image/png'"
        + "\nconst route = /^\\/tiles\\/(\\d+)\\/(\\d+)\\/(\\d+)\\.webp$/",
    },
  })

  assert.match(violations.join('\n'), /image\/png/)
  assert.match(violations.join('\n'), /webp/)
})

test('raster boundary permits numeric DEM PNG resources under terrain routes', () => {
  assert.deepEqual(findRasterBoundaryViolations({
    packageJson: CLEAN_PACKAGE,
    files: {
      'server.mjs': [
        "const route = /^\\/terrain\\/(\\\\d+)\\/(\\\\d+)\\/(\\\\d+)\\.png$/",
        "const contentType = 'image/png'",
        "function sendTerrainTile() { return '/terrain/' }",
      ].join('\n'),
    },
  }), [])
})
