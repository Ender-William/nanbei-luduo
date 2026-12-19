/** 决定 MVT 要素是否进入基础几何渲染。 */

import type { VectorFeature } from '../core/vector-tile.ts'
import {
  ROAD_MIN_ZOOM,
  resolveRoadClass,
} from './line-style.ts'

const LABEL_ONLY_LAYERS = new Set([
  'place',
  'poi',
  'housenumber',
  'aerodrome_label',
  'transportation_name',
  'water_name',
  'mountain_peak',
])

const REGIONAL_BOUNDARY_MIN_ZOOM = 10
const LOCAL_BOUNDARY_MIN_ZOOM = 12
const COUNTRY_ADMIN_LEVEL = 2
const REGION_ADMIN_LEVEL = 4
const LOCAL_ADMIN_LEVEL = 6
const BUILDING_MIN_ZOOM = 14
const BASE_LAYER_DRAW_ORDER = new Map([
  ['terrain', -1],
  ['landcover', 0],
  ['landuse', 1],
  ['park', 2],
  ['water', 3],
  ['aeroway', 4],
  ['building', 5],
  ['boundary', 6],
  ['transportation', 7],
  ['waterway', 8],
])
const UNORDERED_BASE_LAYER = BASE_LAYER_DRAW_ORDER.size
const LANDCOVER_MIN_ZOOM: Readonly<Record<string, number>> = {
  flowerbed: 16,
}
const LANDUSE_MIN_ZOOM: Readonly<Record<string, number>> = {
  college: 15,
  education: 15,
  industrial: 15,
  kindergarten: 15,
  playground: 16,
  pitch: 15,
  school: 15,
  stadium: 15,
  track: 15,
  university: 15,
}

/** 按底图语义排序，确保面类背景不会覆盖建筑与道路。 */
export function compareBaseLayerOrder(left: string, right: string): number {
  return (BASE_LAYER_DRAW_ORDER.get(left) ?? UNORDERED_BASE_LAYER)
    - (BASE_LAYER_DRAW_ORDER.get(right) ?? UNORDERED_BASE_LAYER)
}

export function shouldRenderBaseGeometry(
  layerName: string,
  feature: Pick<VectorFeature, 'properties'>,
  zoom: number,
): boolean {
  if (LABEL_ONLY_LAYERS.has(layerName)) return false
  if (layerName === 'building') return zoom >= BUILDING_MIN_ZOOM
  if (layerName === 'landcover') {
    const subclass = String(feature.properties.subclass || '')
    return zoom >= (LANDCOVER_MIN_ZOOM[subclass] ?? 0)
  }
  if (layerName === 'landuse') {
    const landuseClass = String(feature.properties.class || '')
    return zoom >= (LANDUSE_MIN_ZOOM[landuseClass] ?? 0)
  }
  if (layerName === 'transportation') {
    const roadClass = resolveRoadClass(feature.properties)
    return zoom >= (ROAD_MIN_ZOOM[roadClass] ?? 14)
  }
  if (layerName !== 'boundary') return true
  if (Number(feature.properties.maritime) === 1) return false
  const adminLevel = Number(feature.properties.admin_level)
  if (!Number.isFinite(adminLevel)) return false
  const maxLevel = zoom >= LOCAL_BOUNDARY_MIN_ZOOM
    ? LOCAL_ADMIN_LEVEL
    : zoom >= REGIONAL_BOUNDARY_MIN_ZOOM
      ? REGION_ADMIN_LEVEL
      : COUNTRY_ADMIN_LEVEL
  return adminLevel <= maxLevel
}
