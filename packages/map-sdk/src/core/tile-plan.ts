/**
 * 视口瓦片计划：为 4K 视口和弱网场景提供中心优先、可降级的瓦片集合。
 */

import {
  lonLatToWorld,
  MAX_ZOOM,
  MIN_ZOOM,
  clamp,
} from './mercator.ts'
import type { ViewState, Viewport } from './camera.ts'
import { visibleTiles, type TileId } from './tile.ts'

export interface TilePlan {
  level: number
  tiles: TileId[]
}

export interface TilePlanOptions {
  maxTiles?: number
  reduceDetail?: number
  /** 区域包提供的最深源瓦片层级；相机超过该层级时按 overzoom 缩放。 */
  maxTileZoom?: number
}

const DEFAULT_MAX_TILES = 128

/**
 * 生成一个可渐进加载的瓦片计划。
 *
 * `reduceDetail` 降低瓦片级别而不是改变地理视口：先加载父级瓦片得到
 * 可交互画面，再由渲染器补加载目标级别。
 */
export function planTiles(
  view: ViewState,
  viewport: Viewport,
  options: TilePlanOptions = {},
): TilePlan {
  const maxTiles = options.maxTiles ?? DEFAULT_MAX_TILES
  const reduceDetail = options.reduceDetail ?? 0
  if (!Number.isInteger(maxTiles) || maxTiles < 1) {
    throw new Error('maxTiles 必须是正整数')
  }
  if (!Number.isInteger(reduceDetail) || reduceDetail < 0) {
    throw new Error('reduceDetail 必须是非负整数')
  }
  const maxTileZoom = options.maxTileZoom ?? MAX_ZOOM
  if (
    !Number.isInteger(maxTileZoom)
    || maxTileZoom < MIN_ZOOM
    || maxTileZoom > MAX_ZOOM
  ) {
    throw new Error(`maxTileZoom 必须位于 ${MIN_ZOOM}..${MAX_ZOOM}`)
  }
  const level = clamp(
    Math.floor(view.zoom) - reduceDetail,
    MIN_ZOOM,
    maxTileZoom,
  )
  const candidates = visibleTiles(
    view,
    viewport,
    level,
  )
  const center = lonLatToWorld(view.center)
  const count = 2 ** level
  const ranked = candidates
    .map((tile) => ({
      tile,
      distance: distanceSquared(
        center,
        (tile.x + 0.5) / count,
        (tile.y + 0.5) / count,
      ),
    }))
    .sort((a, b) => a.distance - b.distance)
    .map((entry) => entry.tile)

  return { level, tiles: ranked.slice(0, maxTiles) }
}

function distanceSquared(
  center: readonly [number, number],
  x: number,
  y: number,
): number {
  const dx = x - center[0]
  const dy = y - center[1]
  return dx * dx + dy * dy
}
