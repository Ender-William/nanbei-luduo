/** 使用公开入口核对业务接入时会用到的嵌套字段与事件类型。 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { MapDataClient, type VectorMapEventMap } from '../src/index.ts'

test('public feature, search and readiness fields retain types', async () => {
  const place = { id: 'p', name: 'Park', category: 'park', lon: 1, lat: 2, distance_km: 1.5 }
  const tile = { z: 0, x: 0, y: 0 }
  const client = new MapDataClient('/v1', async input => {
    if (String(input).endsWith('search')) return Response.json({ results: [place] })
    if (String(input).endsWith('readyz')) {
      return Response.json({ service: 'map-data', status: 'ready', checks: { catalog: 'ok' } })
    }
    return Response.json({ provider: 'local', region_code: 'DEMO', package_version: 'A', tile,
      feature: { id: 'p', layer: 'poi', geometry_type: 'Point', properties: { name: 'Park' }, tile } })
  })
  const { feature } = await client.feature({ lon: 1, lat: 2, z: 0 })
  const kind: string | undefined = feature?.geometry_type
  const name: string | number | boolean | null | undefined = feature?.properties.name
  const distance: number | undefined = (await client.search({ q: 'Park' })).results[0].distance_km
  const check: string | undefined = (await client.ready()).checks?.catalog
  const status: VectorMapEventMap['status']['coverage'] = 'covered'
  assert.deepEqual([kind, name, distance, check, status], ['Point', 'Park', 1.5, 'ok', 'covered'])
})
