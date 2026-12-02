/**
 * Web Mercator 基础坐标变换。
 *
 * 世界坐标使用 [0, 1] 归一化范围，避免把 zoom 和像素尺寸混入数据模型。
 */

export type LonLat = readonly [lon: number, lat: number]
export type WorldPoint = readonly [x: number, y: number]

export interface WorldRect {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export const MAX_LATITUDE = 85.05112878
export const MIN_ZOOM = 0
export const MAX_ZOOM = 22

const DEG_TO_RAD = Math.PI / 180

/**
 * 将经纬度转换为归一化 Web Mercator 坐标。
 *
 * 纬度先裁剪到瓦片安全范围，经度按 [-180, 180) 规范化。
 */
export function lonLatToWorld([lon, lat]: LonLat): WorldPoint {
  const safeLon = normalizeLongitude(lon)
  const safeLat = clamp(lat, -MAX_LATITUDE, MAX_LATITUDE)
  const radians = safeLat * DEG_TO_RAD
  const mercatorY = Math.log(
    Math.tan(Math.PI / 4 + radians / 2),
  )

  return [
    (safeLon + 180) / 360,
    (1 - mercatorY / Math.PI) / 2,
  ]
}

/** 将归一化 Web Mercator 坐标转回经纬度。 */
export function worldToLonLat([x, y]: WorldPoint): LonLat {
  const safeX = normalizeWorldX(x)
  const safeY = clamp(y, 0, 1)
  const lon = safeX * 360 - 180
  const mercatorY = Math.PI * (1 - 2 * safeY)
  const lat = Math.atan(Math.sinh(mercatorY)) / DEG_TO_RAD

  return [lon, lat]
}

/** 返回某级瓦片覆盖的归一化世界矩形。 */
export function tileToWorldRect(
  z: number,
  x: number,
  y: number,
): WorldRect {
  const count = tileCount(z)
  if (!Number.isInteger(x) || x < 0 || x >= count) {
    throw new Error(`x 必须位于 0..${count - 1}`)
  }
  if (!Number.isInteger(y) || y < 0 || y >= count) {
    throw new Error(`y 必须位于 0..${count - 1}`)
  }
  const size = 1 / count

  return {
    minX: x * size,
    minY: y * size,
    maxX: (x + 1) * size,
    maxY: (y + 1) * size,
  }
}

/** 返回 zoom 级瓦片的单边数量。 */
export function tileCount(z: number): number {
  if (!Number.isInteger(z) || z < MIN_ZOOM || z > MAX_ZOOM) {
    throw new Error(`zoom 必须位于 ${MIN_ZOOM}..${MAX_ZOOM}`)
  }
  return 2 ** z
}

/** 将经度规范化到 [-180, 180)。 */
export function normalizeLongitude(lon: number): number {
  if (!Number.isFinite(lon)) {
    throw new Error('经度必须是有限数值')
  }
  return ((lon + 180) % 360 + 360) % 360 - 180
}

/** 将世界坐标 x 规范化到 [0, 1)。 */
export function normalizeWorldX(x: number): number {
  if (!Number.isFinite(x)) {
    throw new Error('世界坐标 x 必须是有限数值')
  }
  return ((x % 1) + 1) % 1
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}
