import assert from 'node:assert/strict'
import test from 'node:test'

import { withPlanetilerBounds } from '../tools/planetiler-options.mjs'

test('区域构建把 bbox 下传为 Planetiler 输出边界', () => {
  const actual = withPlanetilerBounds(
    ['--osm-path=region.osm.pbf', '--maxzoom=14'],
    '6.90,43.55,8.00,43.95',
  )

  assert.deepEqual(actual, [
    '--osm-path=region.osm.pbf',
    '--maxzoom=14',
    '--bounds=6.90,43.55,8.00,43.95',
  ])
})
