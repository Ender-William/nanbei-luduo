/**
 * GeoJSON 面填充到屏幕三角形的纯数据转换。
 *
 * 只处理 Polygon/MultiPolygon；投影与颜色由调用方提供，便于在无 WebGL
 * 的 Node 测试中验证洞、MultiPolygon、视口裁剪和颜色语义。
 */

import earcut from 'earcut'

export type RGBA = readonly [number, number, number, number]
export type ScreenPoint = readonly [number, number]

export interface GeoFillFeature {
  type: 'Feature'
  geometry: {
    type: string
    coordinates?: unknown
  }
  properties?: Record<string, unknown> | null
}

export interface GeoFillCollection {
  type: 'FeatureCollection'
  features: GeoFillFeature[]
}

export interface ScreenFillTriangle {
  points: readonly [ScreenPoint, ScreenPoint, ScreenPoint]
  color: RGBA
}

export interface GeoFillLayer {
  collection: GeoFillCollection
  colorFor: (feature: GeoFillFeature) => RGBA | null
}

export interface ScreenFillViewport {
  width: number
  height: number
  margin?: number
}

/**
 * 把面要素投影为屏幕三角形。
 *
 * @param collection GeoJSON FeatureCollection（Polygon/MultiPolygon）
 * @param project WGS84 经纬度到屏幕坐标；返回 null 表示不可投影
 * @param colorFor 每个要素的颜色；返回 null 表示跳过
 * @param viewport 可选视口，用于剔除完全在视口外的面
 */
export function buildScreenFillTriangles(
  collection: GeoFillCollection,
  project: (lon: number, lat: number) => ScreenPoint | null,
  colorFor: (feature: GeoFillFeature) => RGBA | null,
  viewport?: ScreenFillViewport,
): ScreenFillTriangle[] {
  const triangles: ScreenFillTriangle[] = []
  const bounds = normalizeViewport(viewport)
  for (const feature of collection.features) {
    const color = normalizeColor(colorFor(feature))
    if (!color) continue
    const polygons = polygonCoordinates(feature.geometry)
    for (const polygon of polygons) {
      const screenPolygon = projectPolygon(polygon, project)
      if (!screenPolygon || outsideViewport(screenPolygon, bounds)) continue
      triangles.push(...triangulate(screenPolygon, color))
    }
  }
  return triangles
}

function polygonCoordinates(geometry: GeoFillFeature['geometry']): number[][][][] {
  if (geometry.type === 'Polygon') {
    return [asRings(geometry.coordinates)]
  }
  if (geometry.type === 'MultiPolygon') {
    return asPolygons(geometry.coordinates)
  }
  return []
}

function projectPolygon(
  polygon: number[][][],
  project: (lon: number, lat: number) => ScreenPoint | null,
): ScreenPoint[][] | null {
  const rings: ScreenPoint[][] = []
  for (const ring of polygon) {
    const projected: ScreenPoint[] = []
    for (const coordinate of ring) {
      const point = project(coordinate[0], coordinate[1])
      if (point && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
        projected.push(point)
      }
    }
    if (projected.length >= 3) rings.push(projected)
  }
  return rings.length > 0 ? rings : null
}

function triangulate(
  rings: ScreenPoint[][],
  color: RGBA,
): ScreenFillTriangle[] {
  const flat: number[] = []
  const holes: number[] = []
  for (let index = 0; index < rings.length; index += 1) {
    if (index > 0) holes.push(flat.length / 2)
    for (const point of rings[index]) flat.push(point[0], point[1])
  }
  const indices = earcut(flat, holes, 2)
  const triangles: ScreenFillTriangle[] = []
  for (let index = 0; index + 2 < indices.length; index += 3) {
    triangles.push({
      points: [
        pointAt(flat, indices[index]),
        pointAt(flat, indices[index + 1]),
        pointAt(flat, indices[index + 2]),
      ],
      color,
    })
  }
  return triangles
}

function pointAt(flat: number[], index: number): ScreenPoint {
  return [flat[index * 2], flat[index * 2 + 1]]
}

function normalizeColor(color: RGBA | null): RGBA | null {
  if (!color || color.length !== 4) return null
  if (color.some((value) => !Number.isFinite(value))) return null
  return [
    clamp(color[0]),
    clamp(color[1]),
    clamp(color[2]),
    clamp(color[3]),
  ]
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function normalizeViewport(
  viewport?: ScreenFillViewport,
): { width: number; height: number; margin: number } | null {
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
    margin: Math.max(0, Number(viewport.margin ?? 32) || 0),
  }
}

function outsideViewport(
  rings: ScreenPoint[][],
  bounds: { width: number; height: number; margin: number } | null,
): boolean {
  if (!bounds) return false
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const ring of rings) {
    for (const point of ring) {
      minX = Math.min(minX, point[0])
      minY = Math.min(minY, point[1])
      maxX = Math.max(maxX, point[0])
      maxY = Math.max(maxY, point[1])
    }
  }
  return maxX < -bounds.margin
    || maxY < -bounds.margin
    || minX > bounds.width + bounds.margin
    || minY > bounds.height + bounds.margin
}

function asRings(value: unknown): number[][][] {
  if (!Array.isArray(value)) return []
  return value
    .map(asRing)
    .filter((ring) => ring.length > 0)
}

function asRing(value: unknown): number[][] {
  if (!Array.isArray(value)) return []
  return value
    .map(asPosition)
    .filter((point) => point.length >= 2)
}

function asPosition(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 2) return []
  const lon = Number(value[0])
  const lat = Number(value[1])
  return Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : []
}

function asPolygons(value: unknown): number[][][][] {
  if (!Array.isArray(value)) return []
  return value
    .map(asRings)
    .filter((polygon) => polygon.length > 0)
}
