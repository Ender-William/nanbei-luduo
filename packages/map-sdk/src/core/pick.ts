/**
 * 瓦片局部坐标命中测试。
 *
 * 只处理已解码的本地 MVT 要素，不访问 provider 的地点详情。
 */

import type {
  VectorFeature,
  VectorPoint,
  VectorTileLayer,
} from './vector-tile.ts'

export interface VectorFeatureHit {
  layer: string
  feature: VectorFeature
  properties: Record<string, string | number | boolean>
}

const TILE_EXTENT = 4096
const LAYER_PRIORITY: Record<string, number> = {
  place: 0,
  poi: 1,
  mountain_peak: 2,
  park: 3,
  water_name: 4,
  transportation_name: 5,
  building: 6,
  water: 7,
  landuse: 8,
  landcover: 9,
  transportation: 10,
  boundary: 11,
}

/** 在 4096 局部坐标中查找最优先命中的要素。 */
export function hitTestLayers(
  layers: readonly VectorTileLayer[],
  point: VectorPoint,
  tolerance = 96,
): VectorFeatureHit | null {
  const ordered = [...layers].sort(
    (left, right) =>
      (LAYER_PRIORITY[left.name] ?? 99) - (LAYER_PRIORITY[right.name] ?? 99),
  )
  for (const layer of ordered) {
    for (const feature of layer.features) {
      if (hitsFeature(feature, layer.extent, point, tolerance)) {
        return {
          layer: layer.name,
          feature,
          properties: feature.properties,
        }
      }
    }
  }
  return null
}

function hitsFeature(
  feature: VectorFeature,
  extent: number,
  point: VectorPoint,
  tolerance: number,
): boolean {
  const rings = feature.geometry
  if (rings.length === 0) return false
  if (feature.type === 'point') {
    return rings.flat().some(
      (candidate) =>
        distance(point, normalize(candidate, extent)) <= tolerance,
    )
  }
  if (feature.type === 'line') {
    return rings.some((ring) =>
      ring.some((candidate, index) => {
        if (index === 0) return false
        return segmentDistance(
          point,
          normalize(ring[index - 1], extent),
          normalize(candidate, extent),
        ) <= tolerance
      }),
    )
  }
  return pointInPolygon(point, rings, extent)
}

function pointInPolygon(
  point: VectorPoint,
  rings: VectorPoint[][],
  extent: number,
): boolean {
  const outer = rings[0]?.map((item) => normalize(item, extent)) ?? []
  if (!pointInRing(point, outer)) return false
  for (const hole of rings.slice(1)) {
    if (pointInRing(point, hole.map((item) => normalize(item, extent)))) {
      return false
    }
  }
  return true
}

function pointInRing(point: VectorPoint, ring: VectorPoint[]): boolean {
  let inside = false
  for (let index = 0, previous = ring.length - 1;
    index < ring.length; previous = index, index += 1) {
    const current = ring[index]
    const prior = ring[previous]
    const intersects = (current[1] > point[1]) !== (prior[1] > point[1])
      && point[0] < (
        (prior[0] - current[0]) * (point[1] - current[1])
        / (prior[1] - current[1] || Number.EPSILON)
        + current[0]
      )
    if (intersects) inside = !inside
  }
  return inside
}

function segmentDistance(
  point: VectorPoint,
  start: VectorPoint,
  end: VectorPoint,
): number {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return distance(point, start)
  const t = Math.max(0, Math.min(1,
    ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy)
    / lengthSquared,
  ))
  return distance(point, [start[0] + t * dx, start[1] + t * dy])
}

function distance(left: VectorPoint, right: VectorPoint): number {
  return Math.hypot(left[0] - right[0], left[1] - right[1])
}

function normalize(point: VectorPoint, extent: number): VectorPoint {
  const scale = TILE_EXTENT / extent
  return [point[0] * scale, point[1] * scale]
}
