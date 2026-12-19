/** Organic Maps 道路可见层级与缩放级线宽。 */

export type LineStyleProperties = Record<string, unknown>

interface WidthTable {
  minZoom: number
  widths: readonly number[]
}

const DEFAULT_LINE_WIDTH = 1
const THEMATIC_LINE_WIDTHS: Readonly<Record<string, number>> = {
  hiking_routes: 2,
  cycling_routes: 2,
  transit: 2.5,
}
const PATH_SUBCLASSES = new Set([
  'bridleway',
  'cycleway',
  'footway',
  'path',
  'pedestrian',
  'steps',
])

const ROAD_WIDTHS: Record<string, WidthTable> = {
  motorway: {
    minZoom: 6,
    widths: [0.8, 0.9, 1.1, 1.2, 1.5, 1.7, 1.9, 2.8, 3.8],
  },
  trunk: {
    minZoom: 6,
    widths: [0.8, 0.9, 1.1, 1.2, 1.5, 1.7, 1.9, 2.8, 3.8],
  },
  primary: {
    minZoom: 8,
    widths: [0.7, 0.8, 1.2, 1.5, 1.7, 2.3, 3.2],
  },
  secondary: {
    minZoom: 10,
    widths: [1.2, 1.5, 1.7, 2.3, 3.2],
  },
  tertiary: {
    minZoom: 11,
    widths: [0.8, 1.3, 1.8, 2.7],
  },
  unclassified: {
    minZoom: 11,
    widths: [0.8, 1.3, 1.8, 2.7],
  },
  residential: {
    minZoom: 12,
    widths: [0.7, 1, 1.6],
  },
  road: {
    minZoom: 12,
    widths: [0.7, 1, 1.6],
  },
  living_street: {
    minZoom: 12,
    widths: [0.7, 1, 1.6],
  },
  'motorway_link': {
    minZoom: 10,
    widths: [0.8, 1, 1.3, 1.8, 2.6],
  },
  'trunk_link': {
    minZoom: 10,
    widths: [0.8, 1, 1.3, 1.8, 2.6],
  },
  'primary_link': {
    minZoom: 11,
    widths: [0.8, 1, 1.3, 1.8],
  },
  'secondary_link': {
    minZoom: 14,
    widths: [1.8, 2.5],
  },
  'tertiary_link': {
    minZoom: 14,
    widths: [1.8, 2.5],
  },
  path: {
    minZoom: 14,
    widths: [0.9, 1.1, 1.5, 2, 2.8, 3.7],
  },
  track: {
    minZoom: 14,
    widths: [1.1, 1.4, 1.9, 2.5, 3.3, 4.2],
  },
  footway: {
    minZoom: 15,
    widths: [1.5, 2, 2.4, 3.2, 4.2],
  },
  cycleway: {
    minZoom: 13,
    widths: [0.9, 1.1, 1.2, 1.3, 1.4, 1.6, 1.8],
  },
  pedestrian: {
    minZoom: 13,
    widths: [1, 1.6, 2, 2.4, 3, 4, 5],
  },
  steps: {
    minZoom: 15,
    widths: [2.4, 4, 6, 8, 10],
  },
  service: {
    minZoom: 15,
    widths: [1],
  },
}

export const ROAD_MIN_ZOOM: Readonly<Record<string, number>> =
  Object.fromEntries(
    Object.entries(ROAD_WIDTHS).map(([key, table]) => [key, table.minZoom]),
  )

/**
 * 把 OpenMapTiles 的通用 `path`/`minor` 分类还原为 Organic Maps 道路类别。
 */
export function resolveRoadClass(
  properties: LineStyleProperties,
): string {
  const className = String(properties.class || '')
  if (className === 'minor') return 'unclassified'
  if (className !== 'path') return className
  const subclass = String(properties.subclass || '')
  if (subclass === 'platform' || subclass === 'corridor') return 'footway'
  return PATH_SUBCLASSES.has(subclass) ? subclass : className
}

/**
 * 返回道路或基础线图层在当前缩放下应使用的 CSS 像素线宽。
 *
 * 宽度表来自 Organic Maps `Roads.mapcss`；未知道路类别使用 1px，
 * 与原来 WebGL 默认线宽保持一致。
 */
export function lineWidthForFeature(
  layerName: string,
  properties: LineStyleProperties,
  zoom: number,
): number {
  const thematicWidth = THEMATIC_LINE_WIDTHS[layerName]
  if (thematicWidth !== undefined) return thematicWidth
  if (layerName !== 'transportation') return DEFAULT_LINE_WIDTH
  const className = resolveRoadClass(properties)
  const table = ROAD_WIDTHS[className]
  if (!table || zoom < table.minZoom) return DEFAULT_LINE_WIDTH
  const index = Math.min(
    table.widths.length - 1,
    Math.max(0, Math.floor(zoom) - table.minZoom),
  )
  return table.widths[index] ?? DEFAULT_LINE_WIDTH
}
