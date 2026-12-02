/** 本地地图包的视口覆盖和新旧瓦片交接。 */

import { viewportBounds, type ViewState, type Viewport } from './camera.ts'
import { lonLatToWorld, tileToWorldRect, type WorldRect } from './mercator.ts'
import { planTiles } from './tile-plan.ts'
import { tileKey, type TileId } from './tile.ts'

export interface VectorTileSource {
  region?: string
  version?: string
  style: string
  /** 西、南、东、北。缺省用于旧的单源调用。 */
  bounds?: readonly [number, number, number, number]
  minZoom: number
  maxZoom: number
}

export interface CoveredVectorTile {
  key: string
  tile: TileId
  source: VectorTileSource
  coverage: WorldRect[]
}

const WORLD: WorldRect = { minX: 0, minY: 0, maxX: 1, maxY: 1 }

/** 计算视口覆盖的请求。区域包优先覆盖自己范围，较大包补充余下区域。 */
export function planVectorTileCoverage(
  view: ViewState,
  viewport: Viewport,
  sources: readonly VectorTileSource[],
  limit: number,
): CoveredVectorTile[] {
  const zoom = Math.floor(view.zoom)
  const visible = viewportBounds(view, viewport)
  const eligible = sources
    .filter(source => zoom >= source.minZoom)
    .map(source => ({ source, bounds: sourceBounds(source) }))
    .filter(({ bounds }) => intersection(bounds, visible))
    .sort((left, right) => area(left.bounds) - area(right.bounds)
      || right.source.maxZoom - left.source.maxZoom
      || (left.source.region ?? '').localeCompare(right.source.region ?? ''))
  const plans = new Map<number, TileId[]>()
  const owned: WorldRect[] = []
  const tiles: CoveredVectorTile[] = []
  for (const { source, bounds } of eligible) {
    const coverage = subtractAll([bounds], owned)
    if (!coverage.some(rect => intersection(rect, visible))) continue
    const level = Math.min(zoom, source.maxZoom)
    let plan = plans.get(level)
    if (!plan) {
      plan = planTiles(view, viewport, { maxTileZoom: level, maxTiles: limit }).tiles
      plans.set(level, plan)
    }
    tiles.push(...sourceTiles(source, plan, coverage, visible))
    owned.push(bounds)
  }
  const center = lonLatToWorld(view.center)
  return tiles.sort((left, right) => distance(left, center) - distance(right, center))
    .slice(0, limit)
}

/** Visible package bounds used to mask the No Data background, independent of tile readiness. */
export function noDataMask(view: ViewState, viewport: Viewport, sources: readonly VectorTileSource[]): WorldRect[] | null {
  const visible = viewportBounds(view, viewport)
  const covered = sources.flatMap(source => {
    if (view.zoom < source.minZoom) return []
    const rect = intersection(visible, sourceBounds(source))
    return rect ? [rect] : []
  })
  return subtractAll([visible], covered).length ? covered : null
}

/** 用已绘制的瓦片填充新瓦片尚未就绪的片区，地理位置保持不变。 */
export function resolveVectorTileCoverage(
  targets: readonly CoveredVectorTile[],
  previous: readonly CoveredVectorTile[],
  ready: (tile: CoveredVectorTile) => boolean,
): CoveredVectorTile[] {
  const current = targets.filter(ready)
  if (current.length === targets.length) return current
  const replaced = current.flatMap(tile => tile.coverage)
  const fallback = previous.filter(ready).flatMap(tile => {
    const coverage = subtractAll(tile.coverage, replaced)
    return coverage.length ? [{ ...tile, coverage }] : []
  })
  return [...fallback, ...current]
}

/** 将覆盖片区转换为瓦片的局部坐标，用于绘制、标注与拾取裁剪。 */
export function tileLocalCoverage(tile: TileId, rect: WorldRect, extent: number): WorldRect {
  const count = 2 ** tile.z
  return {
    minX: (rect.minX * count - tile.x) * extent,
    minY: (rect.minY * count - tile.y) * extent,
    maxX: (rect.maxX * count - tile.x) * extent,
    maxY: (rect.maxY * count - tile.y) * extent,
  }
}

function sourceTiles(
  source: VectorTileSource,
  plan: readonly TileId[],
  coverage: readonly WorldRect[],
  visible: WorldRect,
): CoveredVectorTile[] {
  return plan.flatMap(tile => {
    const rect = tileToWorldRect(tile.z, tile.x, tile.y)
    const parts = coverage.flatMap(part => {
      const overlap = intersection(part, rect)
      return overlap && intersection(overlap, visible) ? [overlap] : []
    })
    if (parts.length === 0) return []
    const id = tileKey(tile)
    const key = source.region || source.version
      ? JSON.stringify([source.region, source.version, source.style, id])
      : id
    return [{ key, tile, source, coverage: parts }]
  })
}

function sourceBounds(source: VectorTileSource): WorldRect {
  if (!source.bounds) return WORLD
  const [west, south, east, north] = source.bounds
  return {
    minX: (west + 180) / 360,
    maxX: (east + 180) / 360,
    minY: lonLatToWorld([0, north])[1],
    maxY: lonLatToWorld([0, south])[1],
  }
}

function distance(row: CoveredVectorTile, [x, y]: readonly [number, number]): number {
  return Math.min(...row.coverage.map(rect => {
    const dx = Math.max(rect.minX - x, 0, x - rect.maxX)
    const dy = Math.max(rect.minY - y, 0, y - rect.maxY)
    return dx * dx + dy * dy
  }))
}

function area(rect: WorldRect): number {
  return (rect.maxX - rect.minX) * (rect.maxY - rect.minY)
}

function intersection(left: WorldRect, right: WorldRect): WorldRect | null {
  const overlap = {
    minX: Math.max(left.minX, right.minX), minY: Math.max(left.minY, right.minY),
    maxX: Math.min(left.maxX, right.maxX), maxY: Math.min(left.maxY, right.maxY),
  }
  return overlap.minX < overlap.maxX && overlap.minY < overlap.maxY ? overlap : null
}

function subtractAll(rects: WorldRect[], covers: readonly WorldRect[]): WorldRect[] {
  return covers.reduce((parts, cover) => parts.flatMap(part => subtract(part, cover)), rects)
}

function subtract(rect: WorldRect, cover: WorldRect): WorldRect[] {
  const overlap = intersection(rect, cover)
  if (!overlap) return [rect]
  return [
    { ...rect, maxY: overlap.minY },
    { ...rect, minY: overlap.maxY },
    { ...overlap, minX: rect.minX, maxX: overlap.minX },
    { ...overlap, minX: overlap.maxX, maxX: rect.maxX },
  ].filter(part => area(part) > 0)
}
