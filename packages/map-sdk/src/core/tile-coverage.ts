/** 本地地图包的视口覆盖和新旧瓦片交接。 */

import { pitchScale, viewportBounds, type ViewState, type Viewport } from './camera.ts'
import { lonLatToWorld, tileToWorldRect, type WorldRect } from './mercator.ts'
import { tileKey, type TileId } from './tile.ts'
import type { TerrainFormat } from './terrain.ts'
import type { RegionManifest } from '../service/client.ts'

export interface VectorTileSource {
  region?: string
  version?: string
  style: string
  /** 西、南、东、北。缺省用于旧的单源调用。 */
  bounds?: readonly [number, number, number, number]
  minZoom: number
  maxZoom: number
  selectableLayers?: readonly string[]
  layerMinZoom?: Readonly<Record<string, number>>
  terrain?: {
    format: TerrainFormat
    tilePath: string
    minZoom: number
    maxZoom: number
  }
}

/** 让预算测试与运行时使用完全相同的清单映射。 */
export function tileSource(p: RegionManifest): VectorTileSource {
  return {
    region: p.region_code,
    version: p.package_version,
    style: p.style_profile,
    bounds: p.bbox,
    minZoom: p.min_zoom,
    maxZoom: p.max_zoom,
    selectableLayers: p.layer_filter === true ? p.vector_layers : undefined,
    layerMinZoom: p.layer_min_zoom,
    ...(p.terrain?.enabled ? {
      terrain: {
        format: p.terrain.format,
        tilePath: p.terrain.tile_path,
        minZoom: p.terrain.min_zoom,
        maxZoom: p.terrain.max_zoom,
      },
    } : {}),
  }
}

export interface CoveredVectorTile {
  key: string
  tile: TileId
  source: VectorTileSource
  coverage: WorldRect[]
}

const WORLD: WorldRect = { minX: 0, minY: 0, maxX: 1, maxY: 1 }

interface OwnedArea {
  source: VectorTileSource
  parts: WorldRect[]
}

/** 先判断世界坐标轴，再判断相机旋转后的两条屏幕轴。 */
function visibleArea(view: ViewState, viewport: Viewport) {
  const envelope = viewportBounds(view, viewport)
  const [cx, cy] = lonLatToWorld(view.center)
  const angle = view.bearing * Math.PI / 180
  const c = Math.cos(angle), s = Math.sin(angle)
  const ac = Math.abs(c), as = Math.abs(s)
  const scale = 2 * 256 * 2 ** view.zoom
  const w = viewport.width / scale, h = viewport.height / scale / pitchScale(view)
  const intersects = (rect: WorldRect) => {
    if (!intersection(rect, envelope)) return false
    if (!view.bearing) return true
    const x = (rect.minX + rect.maxX) / 2 - cx, y = (rect.minY + rect.maxY) / 2 - cy
    const rx = (rect.maxX - rect.minX) / 2, ry = (rect.maxY - rect.minY) / 2
    return Math.abs(c * x - s * y) < w + ac * rx + as * ry
      && Math.abs(s * x + c * y) < h + as * rx + ac * ry
  }
  return { envelope, intersects }
}

type VisibleArea = ReturnType<typeof visibleArea>

function areas(zoom: number, sources: readonly VectorTileSource[], visible: VisibleArea): OwnedArea[] {
  const eligible = sources
    .filter(source => zoom >= source.minZoom)
    .map(source => ({ source, bounds: sourceBounds(source) }))
    .filter(({ bounds }) => visible.intersects(bounds))
    .sort((left, right) => area(left.bounds) - area(right.bounds)
      || right.source.maxZoom - left.source.maxZoom
      || (left.source.region ?? '').localeCompare(right.source.region ?? ''))
  const owned: WorldRect[] = []
  const result: OwnedArea[] = []
  for (const { source, bounds } of eligible) {
    const parts = subtractAll([bounds], owned).filter(visible.intersects)
    if (parts.length) result.push({ source, parts })
    owned.push(bounds)
  }
  return result
}

/** 先裁剪区域，再用共享预算选择能容纳整个视口的最高层级。 */
export function planVectorTileCoverage(
  view: ViewState,
  viewport: Viewport,
  sources: readonly VectorTileSource[],
  limit: number,
): CoveredVectorTile[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('瓦片预算必须是正整数')
  const zoom = Math.floor(view.zoom)
  const visible = visibleArea(view, viewport)
  const regions = areas(zoom, sources, visible)
  if (!regions.length) return []
  const minimum = Math.min(...regions.map(r => r.source.minZoom))
  const maximum = Math.min(zoom, Math.max(...regions.map(r => r.source.maxZoom)))
  const center = lonLatToWorld(view.center)
  for (let level = maximum; level >= minimum; level--) {
    const tiles: CoveredVectorTile[] = []
    for (const region of regions) {
      const { source } = region
      const z = Math.max(source.minZoom, Math.min(level, source.maxZoom))
      const remaining = level === minimum ? Infinity : limit - tiles.length
      tiles.push(...sourceTiles(region, z, visible, remaining))
      if (level !== minimum && tiles.length > limit) break
    }
    if (tiles.length <= limit || level === minimum) {
      return tiles.sort((a, b) => distance(a, center) - distance(b, center)).slice(0, limit)
    }
  }
  return []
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
  const identity = ({ source }: CoveredVectorTile) =>
    JSON.stringify([source.region, source.version, source.style])
  const active = new Set(targets.map(identity))
  const fallback = previous.filter(tile => active.has(identity(tile)) && ready(tile)).flatMap(tile => {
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
  { source, parts }: OwnedArea, z: number, visible: VisibleArea, limit: number,
): CoveredVectorTile[] {
  const tiles = new Map<number, CoveredVectorTile>()
  const n = 2 ** z
  for (const part of parts) {
    const bounds = intersection(visible.envelope, part)
    if (!bounds) continue
    const endY = Math.min(n, Math.ceil(bounds.maxY * n)), endX = Math.min(n, Math.ceil(bounds.maxX * n))
    for (let y = Math.max(0, Math.floor(bounds.minY * n)); y < endY; y++) {
      for (let x = Math.max(0, Math.floor(bounds.minX * n)); x < endX; x++) {
        const overlap = intersection(tileToWorldRect(z, x, y), part)
        if (!overlap || !visible.intersects(overlap)) continue
        const id = x + y * n
        const entry = tiles.get(id) ?? createTile(source, { z, x, y })
        entry.coverage.push(overlap)
        tiles.set(id, entry)
        if (tiles.size > limit) return [...tiles.values()]
      }
    }
  }
  return [...tiles.values()]
}

function createTile(source: VectorTileSource, tile: TileId): CoveredVectorTile {
  const id = tileKey(tile)
  const key = source.region || source.version
    ? JSON.stringify([source.region, source.version, source.style, id])
    : id
  return { key, tile, source, coverage: [] }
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
