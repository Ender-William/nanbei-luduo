/**
 * 业务点位覆盖层的屏幕聚类、命中和展开层级计算。
 *
 * 输入保持 WGS84 与业务属性，输出只含屏幕坐标；所有计算在浏览器完成，
 * 不向地图供应商发送点位、筛选条件或用户标注。
 */

import type { RGBA } from './geo-fill.ts'

export interface PointOverlayFeature {
  id?: string
  lon: number
  lat: number
  color: RGBA
  radius: number
  properties?: Record<string, unknown>
}

export interface PointOverlayViewport {
  width: number
  height: number
  /** 视口外保留的像素边距，避免圆点在边缘被裁掉。 */
  margin?: number
}

export interface PointOverlayOptions {
  clusterRadius?: number
  clusterMaxZoom?: number
  maxPoints?: number
}

interface BasePointSymbol {
  x: number
  y: number
  lon: number
  lat: number
  zoom: number
  radius: number
  color: RGBA
}

export interface ProjectedPointSymbol extends BasePointSymbol {
  kind: 'point'
  featureIndex: number
}

export interface ProjectedClusterSymbol extends BasePointSymbol {
  kind: 'cluster'
  count: number
  memberIndices: readonly number[]
}

export type PointOverlaySymbol =
  | ProjectedPointSymbol
  | ProjectedClusterSymbol

interface ProjectedFeature {
  index: number
  x: number
  y: number
}

interface MutableCluster {
  members: number[]
  sumX: number
  sumY: number
  sumLon: number
  sumLat: number
  centerX: number
  centerY: number
  cellX: number
  cellY: number
}

const DEFAULT_CLUSTER_RADIUS = 40
const DEFAULT_CLUSTER_MAX_ZOOM = 6
const DEFAULT_MAX_POINTS = 5000
const DEFAULT_VIEWPORT_MARGIN = 32
const HIT_TEST_PADDING = 4
const SMALL_CLUSTER_LIMIT = 10
const MEDIUM_CLUSTER_LIMIT = 50
const SMALL_CLUSTER_RADIUS = 12
const MEDIUM_CLUSTER_RADIUS = 17
const LARGE_CLUSTER_RADIUS = 23
const EXPANSION_ZOOM_STEP = 0.5
const EXPANSION_ZOOM_MARGIN = 4
const MAX_MERCATOR_LATITUDE = 85.0511287798066

/**
 * 把业务点投影并按屏幕距离聚类。
 *
 * 聚类只在 `clusterMaxZoom` 及以下启用；每个点只加入最近的候选簇，
 * 输出顺序按首个成员索引稳定排序，便于点击命中和验收复现。
 */
export function projectPointOverlay(
  features: readonly PointOverlayFeature[],
  project: (lon: number, lat: number) => readonly [number, number] | null,
  zoom: number,
  viewport?: PointOverlayViewport,
  options: PointOverlayOptions = {},
): PointOverlaySymbol[] {
  const maxPoints = normalizePositiveInt(
    options.maxPoints,
    DEFAULT_MAX_POINTS,
  )
  const projected = projectFeatures(
    features.slice(0, maxPoints),
    project,
    normalizeViewport(viewport),
  )
  if (projected.length === 0) return []
  const clusterMaxZoom = normalizeNumber(
    options.clusterMaxZoom,
    DEFAULT_CLUSTER_MAX_ZOOM,
  )
  if (zoom > clusterMaxZoom) {
    return projected.map((point) =>
      pointSymbol(features[point.index], point, zoom))
  }
  const clusterRadius = normalizePositiveNumber(
    options.clusterRadius,
    DEFAULT_CLUSTER_RADIUS,
  )
  const clusters = clusterProjected(
    projected,
    features,
    clusterRadius,
  )
  return clusters
    .sort((left, right) => left.members[0] - right.members[0])
    .map((cluster) => clusterSymbol(cluster, features, zoom))
}

/** 返回距离点击位置最近且落在圆内的符号；空白返回 null。 */
export function hitTestPointOverlay(
  symbols: readonly PointOverlaySymbol[],
  x: number,
  y: number,
  padding = HIT_TEST_PADDING,
): PointOverlaySymbol | null {
  const tolerance = Number.isFinite(padding) ? Math.max(0, padding) : 0
  let best: PointOverlaySymbol | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const symbol of symbols) {
    const distance = Math.hypot(symbol.x - x, symbol.y - y)
    if (distance > symbol.radius + tolerance) continue
    if (distance < bestDistance) {
      best = symbol
      bestDistance = distance
    }
  }
  return best
}

/**
 * 估算点击聚合簇后应放大到的层级。
 *
 * 逐 0.5 级探测，直到至少一对成员在屏幕上分开；相同坐标的成员会在
 * 上限层级仍保持聚合，此时返回上限。
 */
export function estimateClusterExpansionZoom(
  symbol: PointOverlaySymbol | null,
  features: readonly PointOverlayFeature[],
  projectAtZoom: (
    zoom: number,
    lon: number,
    lat: number,
  ) => readonly [number, number] | null,
  options: PointOverlayOptions = {},
): number | null {
  if (!symbol || symbol.kind !== 'cluster') return null
  const clusterRadius = normalizePositiveNumber(
    options.clusterRadius,
    DEFAULT_CLUSTER_RADIUS,
  )
  const clusterMaxZoom = normalizeNumber(
    options.clusterMaxZoom,
    DEFAULT_CLUSTER_MAX_ZOOM,
  )
  const upperBound = clusterMaxZoom + EXPANSION_ZOOM_MARGIN
  for (
    let zoom = symbol.zoom + EXPANSION_ZOOM_STEP;
    zoom <= upperBound;
    zoom += EXPANSION_ZOOM_STEP
  ) {
    if (membersSeparate(symbol, features, projectAtZoom, zoom, clusterRadius)) {
      return Math.round(zoom * 2) / 2
    }
  }
  return upperBound
}

/** 聚合圆半径分档，供渲染与测试共用。 */
export function clusterRadiusForCount(count: number): number {
  if (count < SMALL_CLUSTER_LIMIT) return SMALL_CLUSTER_RADIUS
  if (count < MEDIUM_CLUSTER_LIMIT) return MEDIUM_CLUSTER_RADIUS
  return LARGE_CLUSTER_RADIUS
}

function projectFeatures(
  features: readonly PointOverlayFeature[],
  project: (lon: number, lat: number) => readonly [number, number] | null,
  viewport: PointOverlayViewport | null,
): ProjectedFeature[] {
  const projected: ProjectedFeature[] = []
  features.forEach((feature, index) => {
    if (!isRenderableFeature(feature)) return
    const screen = project(feature.lon, feature.lat)
    if (!screen) return
    const [x, y] = screen
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (viewport && outsideViewport(x, y, viewport)) return
    projected.push({ index, x, y })
  })
  return projected
}

function clusterProjected(
  projected: readonly ProjectedFeature[],
  features: readonly PointOverlayFeature[],
  clusterRadius: number,
): MutableCluster[] {
  const clusters: MutableCluster[] = []
  const grid = new globalThis.Map<string, MutableCluster[]>()
  for (const point of projected) {
    const cellX = Math.floor(point.x / clusterRadius)
    const cellY = Math.floor(point.y / clusterRadius)
    const target = nearestCluster(
      grid,
      cellX,
      cellY,
      point,
      clusterRadius,
    )
    if (!target) {
      const created = createCluster(
        point,
        features[point.index],
        clusterRadius,
      )
      clusters.push(created)
      addToGrid(grid, created)
      continue
    }
    removeFromGrid(grid, target)
    addMember(target, point, features[point.index], clusterRadius)
    addToGrid(grid, target)
  }
  return clusters.filter((cluster) => cluster.members.length > 1)
    .concat(clusters.filter((cluster) => cluster.members.length === 1))
}

function nearestCluster(
  grid: ReadonlyMap<string, MutableCluster[]>,
  cellX: number,
  cellY: number,
  point: ProjectedFeature,
  radius: number,
): MutableCluster | null {
  let best: MutableCluster | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      const bucket = grid.get(cellKey(cellX + dx, cellY + dy))
      if (!bucket) continue
      for (const cluster of bucket) {
        const distance = Math.hypot(
          cluster.centerX - point.x,
          cluster.centerY - point.y,
        )
        if (distance <= radius && distance < bestDistance) {
          best = cluster
          bestDistance = distance
        }
      }
    }
  }
  return best
}

function createCluster(
  point: ProjectedFeature,
  feature: PointOverlayFeature,
  clusterRadius: number,
): MutableCluster {
  const cellX = Math.floor(point.x / clusterRadius)
  const cellY = Math.floor(point.y / clusterRadius)
  return {
    members: [point.index],
    sumX: point.x,
    sumY: point.y,
    sumLon: feature.lon,
    sumLat: feature.lat,
    centerX: point.x,
    centerY: point.y,
    cellX,
    cellY,
  }
}

function addMember(
  cluster: MutableCluster,
  point: ProjectedFeature,
  feature: PointOverlayFeature,
  clusterRadius: number,
): void {
  cluster.members.push(point.index)
  cluster.sumX += point.x
  cluster.sumY += point.y
  cluster.sumLon += feature.lon
  cluster.sumLat += feature.lat
  const count = cluster.members.length
  cluster.centerX = cluster.sumX / count
  cluster.centerY = cluster.sumY / count
  cluster.cellX = Math.floor(cluster.centerX / clusterRadius)
  cluster.cellY = Math.floor(cluster.centerY / clusterRadius)
}

function addToGrid(
  grid: Map<string, MutableCluster[]>,
  cluster: MutableCluster,
): void {
  const key = cellKey(cluster.cellX, cluster.cellY)
  const bucket = grid.get(key)
  if (bucket) bucket.push(cluster)
  else grid.set(key, [cluster])
}

function removeFromGrid(
  grid: Map<string, MutableCluster[]>,
  cluster: MutableCluster,
): void {
  const key = cellKey(cluster.cellX, cluster.cellY)
  const bucket = grid.get(key)
  if (!bucket) return
  const index = bucket.indexOf(cluster)
  if (index >= 0) bucket.splice(index, 1)
  if (bucket.length === 0) grid.delete(key)
}

function cellKey(x: number, y: number): string {
  return `${x}:${y}`
}

function clusterSymbol(
  cluster: MutableCluster,
  features: readonly PointOverlayFeature[],
  zoom: number,
): PointOverlaySymbol {
  if (cluster.members.length === 1) {
    return pointSymbol(features[cluster.members[0]], {
      index: cluster.members[0],
      x: cluster.centerX,
      y: cluster.centerY,
    }, zoom)
  }
  const count = cluster.members.length
  return {
    kind: 'cluster',
    x: cluster.centerX,
    y: cluster.centerY,
    lon: cluster.sumLon / count,
    lat: cluster.sumLat / count,
    zoom,
    radius: clusterRadiusForCount(count),
    color: features[cluster.members[0]].color,
    count,
    memberIndices: [...cluster.members],
  }
}

function pointSymbol(
  feature: PointOverlayFeature,
  point: ProjectedFeature,
  zoom: number,
): ProjectedPointSymbol {
  return {
    kind: 'point',
    x: point.x,
    y: point.y,
    lon: feature.lon,
    lat: feature.lat,
    zoom,
    radius: Math.max(0.5, feature.radius),
    color: feature.color,
    featureIndex: point.index,
  }
}

function membersSeparate(
  symbol: ProjectedClusterSymbol,
  features: readonly PointOverlayFeature[],
  projectAtZoom: (
    zoom: number,
    lon: number,
    lat: number,
  ) => readonly [number, number] | null,
  zoom: number,
  clusterRadius: number,
): boolean {
  const screens: Array<readonly [number, number]> = []
  for (const index of symbol.memberIndices) {
    const feature = features[index]
    if (!feature) continue
    const screen = projectAtZoom(zoom, feature.lon, feature.lat)
    if (screen && Number.isFinite(screen[0]) && Number.isFinite(screen[1])) {
      screens.push(screen)
    }
  }
  for (let left = 0; left < screens.length; left += 1) {
    for (let right = left + 1; right < screens.length; right += 1) {
      if (Math.hypot(
        screens[left][0] - screens[right][0],
        screens[left][1] - screens[right][1],
      ) > clusterRadius) {
        return true
      }
    }
  }
  return false
}

function isRenderableFeature(feature: PointOverlayFeature): boolean {
  return Number.isFinite(feature.lon)
    && Number.isFinite(feature.lat)
    && feature.lon >= -180
    && feature.lon <= 180
    && Math.abs(feature.lat) <= MAX_MERCATOR_LATITUDE
}

function normalizeViewport(
  viewport?: PointOverlayViewport,
): PointOverlayViewport | null {
  if (
    !viewport
    || !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || viewport.width <= 0
    || viewport.height <= 0
  ) {
    return null
  }
  return {
    width: viewport.width,
    height: viewport.height,
    margin: Math.max(0, Number(viewport.margin ?? DEFAULT_VIEWPORT_MARGIN) || 0),
  }
}

function outsideViewport(
  x: number,
  y: number,
  viewport: PointOverlayViewport,
): boolean {
  const margin = viewport.margin ?? DEFAULT_VIEWPORT_MARGIN
  return x < -margin
    || y < -margin
    || x > viewport.width + margin
    || y > viewport.height + margin
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || (value as number) <= 0) return fallback
  return Math.floor(value as number)
}

function normalizePositiveNumber(
  value: number | undefined,
  fallback: number,
): number {
  if (!Number.isFinite(value) || (value as number) <= 0) return fallback
  return value as number
}

function normalizeNumber(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return value as number
}
