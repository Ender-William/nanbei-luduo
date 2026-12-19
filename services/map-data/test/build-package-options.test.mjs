import assert from 'node:assert/strict'
import test from 'node:test'

import {
  withCapabilityArgs,
  withPlanetilerBounds,
} from '../tools/planetiler-options.mjs'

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

test('区域构建把地图能力参数下传给 manifest 提取器', () => {
  const actual = withCapabilityArgs(
    ['--region-code', 'MC'],
    {
      'style-profiles': 'default,outdoors,hiking',
      'vector-layers': 'base,hiking_routes',
      'terrain-format': 'float32',
      'terrain-path': '/v1/packages/MC/terrain/{z}/{x}/{y}.dem',
      'terrain-min-zoom': '8',
      'terrain-max-zoom': '14',
    },
  )

  assert.deepEqual(actual, [
    '--region-code', 'MC',
    '--style-profiles', 'default,outdoors,hiking',
    '--vector-layers', 'base,hiking_routes',
    '--terrain-format', 'float32',
    '--terrain-path', '/v1/packages/MC/terrain/{z}/{x}/{y}.dem',
    '--terrain-min-zoom', '8',
    '--terrain-max-zoom', '14',
  ])
})
