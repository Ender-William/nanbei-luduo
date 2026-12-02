import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  clusterRadiusForCount,
  estimateClusterExpansionZoom,
  hitTestPointOverlay,
  projectPointOverlay,
  type PointOverlayFeature,
  type PointOverlaySymbol,
  type ProjectedClusterSymbol,
} from '../src/core/point-overlay.ts'

const COLOR = [0.1, 0.5, 0.7, 0.9] as const
const OTHER_COLOR = [0.8, 0.2, 0.1, 0.8] as const
const VIEWPORT = { width: 500, height: 500, margin: 0 }

function point(
  lon: number,
  lat: number,
  color: PointOverlayFeature['color'] = COLOR,
): PointOverlayFeature {
  return { lon, lat, color, radius: 6, properties: { lon, lat } }
}

function project(lon: number, lat: number): readonly [number, number] {
  return [lon * 10, lat * 10]
}

test('projects valid points and drops invalid or offscreen input', () => {
  const symbols = projectPointOverlay(
    [
      point(0, 0),
      point(Number.NaN, 0),
      point(200, 0),
      point(0, 90),
      point(100, 100),
    ],
    project,
    2,
    VIEWPORT,
  )

  assert.deepEqual(
    symbols.map((symbol) => symbol.kind),
    ['point'],
  )
  assert.equal((symbols[0] as { featureIndex: number }).featureIndex, 0)
})

test('clusters nearby points, keeps distant points separate and stable', () => {
  const symbols = projectPointOverlay(
    [
      point(0, 0),
      point(1, 0),
      point(50, 0),
      point(1.5, 0),
    ],
    project,
    1,
    VIEWPORT,
    { clusterRadius: 30 },
  )

  assert.equal(symbols.length, 2)
  assert.equal(symbols[0].kind, 'cluster')
  assert.equal((symbols[0] as ProjectedClusterSymbol).count, 3)
  assert.deepEqual(
    (symbols[0] as ProjectedClusterSymbol).memberIndices,
    [0, 1, 3],
  )
  assert.equal(symbols[1].kind, 'point')
  assert.equal((symbols[1] as { featureIndex: number }).featureIndex, 2)
})

test('cluster radius follows count tiers and uses first member color', () => {
  assert.equal(clusterRadiusForCount(2), 12)
  assert.equal(clusterRadiusForCount(10), 17)
  assert.equal(clusterRadiusForCount(50), 23)
  const symbols = projectPointOverlay(
    [point(0, 0, OTHER_COLOR), point(0.5, 0), point(1, 0)],
    project,
    1,
    VIEWPORT,
    { clusterRadius: 30 },
  )
  const cluster = symbols[0] as ProjectedClusterSymbol
  assert.equal(cluster.radius, 12)
  assert.deepEqual(cluster.color, OTHER_COLOR)
  assert.equal(cluster.lon, 0.5)
  assert.equal(cluster.lat, 0)
})

test('zoom above clusterMaxZoom renders every point separately', () => {
  const symbols = projectPointOverlay(
    [point(0, 0), point(0.1, 0), point(0.2, 0)],
    project,
    7,
    VIEWPORT,
    { clusterMaxZoom: 6, clusterRadius: 40 },
  )

  assert.equal(symbols.length, 3)
  assert.ok(symbols.every((symbol) => symbol.kind === 'point'))
})

test('viewport margin retains edge points and rejects fully outside points', () => {
  const symbols = projectPointOverlay(
    [point(0, 0), point(51, 0), point(-51, 0)],
    project,
    4,
    { width: 500, height: 500, margin: 12 },
  )

  assert.deepEqual(
    symbols.map((symbol) => symbol.kind),
    ['point', 'point'],
  )
})

test('hit testing distinguishes point, cluster, empty and boundary', () => {
  const symbols: PointOverlaySymbol[] = [
    {
      kind: 'point',
      x: 10,
      y: 10,
      lon: 0,
      lat: 0,
      zoom: 2,
      radius: 6,
      color: COLOR,
      featureIndex: 0,
    },
    {
      kind: 'cluster',
      x: 60,
      y: 60,
      lon: 1,
      lat: 1,
      zoom: 2,
      radius: 12,
      color: COLOR,
      count: 4,
      memberIndices: [1, 2, 3, 4],
    },
  ]

  assert.equal(hitTestPointOverlay(symbols, 10, 10)?.kind, 'point')
  assert.equal(hitTestPointOverlay(symbols, 60, 60)?.kind, 'cluster')
  assert.equal(hitTestPointOverlay(symbols, 200, 200), null)
  assert.equal(hitTestPointOverlay(symbols, 18, 10)?.kind, 'point')
  assert.equal(hitTestPointOverlay(symbols, 21, 10), null)
})

test('cluster expansion zoom grows until members separate', () => {
  const features = [point(0, 0), point(0.001, 0)]
  const symbols = projectPointOverlay(
    features,
    project,
    2,
    VIEWPORT,
  )
  const cluster = symbols[0] as ProjectedClusterSymbol
  const expansion = estimateClusterExpansionZoom(
    cluster,
    features,
    (zoom, lon, lat) => [
      lon * 256 * 2 ** zoom,
      lat * 256 * 2 ** zoom,
    ],
    { clusterRadius: 40, clusterMaxZoom: 6 },
  )

  assert.ok(expansion !== null)
  assert.ok(expansion > cluster.zoom)
  assert.ok(expansion <= 10)
})

test('identical members stay at the expansion upper bound', () => {
  const features = [point(0, 0), point(0, 0)]
  const symbols = projectPointOverlay(features, project, 2, VIEWPORT)
  const cluster = symbols[0] as ProjectedClusterSymbol

  assert.equal(
    estimateClusterExpansionZoom(
      cluster,
      features,
      () => [0, 0],
      { clusterMaxZoom: 6 },
    ),
    10,
  )
  assert.equal(
    estimateClusterExpansionZoom(
      symbols[0].kind === 'cluster' ? null : symbols[0],
      features,
      () => [0, 0],
    ),
    null,
  )
})

test('500-point projection and clustering stays within a broad budget', () => {
  const features: PointOverlayFeature[] = []
  for (let index = 0; index < 500; index += 1) {
    features.push(point(
      (index % 25) * 0.2,
      Math.floor(index / 25) * 0.2,
    ))
  }
  const started = performance.now()
  const symbols = projectPointOverlay(
    features,
    project,
    2,
    { width: 1200, height: 800 },
    { clusterRadius: 40 },
  )
  const elapsed = performance.now() - started

  assert.ok(symbols.length > 0)
  assert.ok(elapsed < 100, `projection took ${elapsed.toFixed(2)}ms`)
})
