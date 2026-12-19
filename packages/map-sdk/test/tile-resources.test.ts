import assert from 'node:assert/strict'
import test from 'node:test'

import { planVectorTileCoverage, tileSource } from '../src/core/tile-coverage.ts'
import { planTileResources, resourceUrl } from '../src/core/tile-resources.ts'
import type { RegionManifest } from '../src/service/client.ts'
import { normalizeMapLayerVisibility } from '../src/style/layer-mode.ts'

const manifest: RegionManifest = {
  region_code: 'ALPS', package_version: 'v1', region_name: 'Alps', style_profile: 'default-light',
  min_zoom: 0, max_zoom: 14, bbox: [-5, -10, 5, 10],
  vector_layers: ['base', 'hiking_routes', 'cycling_routes', 'transit'],
  layer_filter: true, layer_min_zoom: { hiking_routes: 12, cycling_routes: 13, transit: 10 },
}
const enabled = normalizeMapLayerVisibility({ hiking: true, cycling: true, subway: true })

function coverage(source: RegionManifest, zoom = 14) {
  return planVectorTileCoverage({ center: [0, 0], zoom, bearing: 0, pitch: 0 },
    { width: 400, height: 240 }, [tileSource(source)], 128)
}

test('initial resources exclude disabled layers and share the same base keys when toggled', () => {
  const rows = coverage(manifest)
  const initial = planTileResources(rows, normalizeMapLayerVisibility())
  const active = planTileResources(rows, enabled)
  assert.equal(initial.length, rows.length)
  assert.ok(initial.every(row => row.layer === 'base'))
  assert.deepEqual(active.slice(0, rows.length), initial)
  assert.equal(active.length, rows.length * 4)
  assert.equal(new Set(active.map(row => row.key)).size, active.length)
  const urls = active.map(row => new URL(resourceUrl('https://demo.test/maps/v1', row)))
  assert.ok(urls.every(url => url.pathname.startsWith('/maps/v1/packages/ALPS/tiles/')))
  assert.ok(urls.every(url => url.searchParams.get('v') === 'v1'))
  assert.deepEqual(new Set(urls.map(url => url.searchParams.get('layers'))),
    new Set(['base', 'hiking_routes', 'cycling_routes', 'transit']))
})

test('layer requests respect source zoom, metadata and legacy servers', () => {
  const rows = coverage(manifest, 11)
  assert.deepEqual(new Set(planTileResources(rows, enabled).map(row => row.layer)),
    new Set(['base', 'transit']))
  for (const source of [{ ...manifest, layer_filter: false }, { ...manifest, vector_layers: ['base'] }]) {
    const plan = planTileResources(coverage(source), enabled)
    assert.ok(plan.every(row => !resourceUrl('/v1', row).includes('layers=')))
  }
})
