/**
 * 矢量瓦片标识、URL 和视口可见瓦片计算。
 */

import { viewportBounds, type ViewState, type Viewport } from './camera.ts'
import { MAX_ZOOM, MIN_ZOOM } from './mercator.ts'

export interface TileId {
  z: number
  x: number
  y: number
}

export interface TileUrlOptions {
  /** 区域包代码；同源代理用它选择 active 区域包。 */
  region?: string
  /** 包版本；用于隔离浏览器 HTTP/LRU 缓存。 */
  version?: string
}

/** 校验瓦片坐标，成功返回 true，失败抛出带字段名的错误。 */
export function validateTile(tile: TileId): true {
  if (!Number.isInteger(tile.z) || tile.z < MIN_ZOOM || tile.z > MAX_ZOOM) {
    throw new Error(`zoom 必须位于 ${MIN_ZOOM}..${MAX_ZOOM}`)
  }
  const count = 2 ** tile.z
  if (!Number.isInteger(tile.x) || tile.x < 0 || tile.x >= count) {
    throw new Error(`x 必须位于 0..${count - 1}`)
  }
  if (!Number.isInteger(tile.y) || tile.y < 0 || tile.y >= count) {
    throw new Error(`y 必须位于 0..${count - 1}`)
  }
  return true
}

/** 稳定、可缓存的瓦片键。 */
export function tileKey(tile: TileId): string {
  validateTile(tile)
  return `${tile.z}/${tile.x}/${tile.y}`
}

/** 生成 Pseudos 矢量瓦片 URL；绝不允许回落到 PNG 地图图片。 */
export function tileUrl(
  baseUrl: string,
  style: string,
  tile: TileId,
  options: TileUrlOptions = {},
): string {
  validateTile(tile)
  const base = baseUrl.replace(/\/+$/, '')
  const region = options.region?.trim()
  const version = options.version?.trim()
  const query = new URLSearchParams()
  if (region) query.set('region', region)
  if (version) query.set('v', version)
  const suffix = query.size > 0 ? `?${query.toString()}` : ''
  return `${base}/${encodeURIComponent(style)}/${tile.z}/${tile.x}/${tile.y}.mvt${suffix}`
}

/** Build a native map-data URL for a versioned regional source. */
export function packageTileUrl(
  baseUrl: string, style: string, tile: TileId, source: TileUrlOptions = {},
): string {
  if (!source.region) throw new Error('缺少区域代码')
  const base = baseUrl.replace(/\/+$/, '')
  const path = base + '/packages/' + encodeURIComponent(source.region) + '/tiles'
  return tileUrl(path, style, tile, { version: source.version })
}

/** Compute the tile envelope in the same Mercator plane used by the renderer. */
export function visibleTiles(
  view: ViewState,
  viewport: Viewport,
  tileZoom = Math.floor(view.zoom),
): TileId[] {
  if (viewport.width <= 0 || viewport.height <= 0) {
    throw new Error('viewport 宽高必须大于 0')
  }
  const bounds = viewportBounds(view, viewport)
  const zoom = tileZoom
  if (!Number.isInteger(zoom) || zoom < MIN_ZOOM || zoom > MAX_ZOOM) {
    throw new Error(`tileZoom 必须位于 ${MIN_ZOOM}..${MAX_ZOOM}`)
  }
  const count = 2 ** zoom
  const minX = Math.floor(bounds.minX * count)
  const maxX = Math.floor(bounds.maxX * count)
  const minY = Math.floor(bounds.minY * count)
  const maxY = Math.floor(bounds.maxY * count)
  const tiles: TileId[] = []

  for (let y = clampTile(minY, count); y <= clampTile(maxY, count); y += 1) {
    for (let x = clampTile(minX, count); x <= clampTile(maxX, count); x += 1) {
      tiles.push({ z: zoom, x, y })
    }
  }
  return tiles
}

function clampTile(value: number, count: number): number {
  return Math.max(0, Math.min(count - 1, value))
}
