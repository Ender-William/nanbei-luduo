/** POI 类别到本地图标、颜色与优先级的映射。 */

import type {
  VectorPoint,
  VectorTileLayer,
} from '../core/vector-tile.ts'

export type IconId =
  | 'hospital'
  | 'pharmacy'
  | 'transport'
  | 'fuel'
  | 'parking'
  | 'police'
  | 'water'
  | 'toilet'
  | 'post'
  | 'tourism'
  | 'eat'
  | 'hotel'
  | 'bank'
  | 'atm'
  | 'shopping'
  | 'aerodrome'

export interface IconDefinition {
  id: IconId
  label: string
  color: readonly [number, number, number]
  priority: number
}

export const ICON_DEFINITIONS: readonly IconDefinition[] = [
  { id: 'hospital', label: '医院', color: [0.9, 0.22, 0.2], priority: 0 },
  { id: 'pharmacy', label: '药店', color: [0.16, 0.65, 0.4], priority: 1 },
  { id: 'transport', label: '交通', color: [0.2, 0.45, 0.85], priority: 2 },
  { id: 'fuel', label: '加油', color: [0.35, 0.55, 0.3], priority: 3 },
  { id: 'parking', label: '停车', color: [0.28, 0.42, 0.62], priority: 4 },
  { id: 'police', label: '警察', color: [0.15, 0.3, 0.6], priority: 5 },
  { id: 'water', label: '饮水', color: [0.15, 0.62, 0.8], priority: 6 },
  { id: 'toilet', label: '厕所', color: [0.45, 0.5, 0.56], priority: 7 },
  { id: 'post', label: '邮政', color: [0.85, 0.62, 0.12], priority: 8 },
  { id: 'tourism', label: '旅游', color: [0.1, 0.6, 0.58], priority: 9 },
  { id: 'eat', label: '餐饮', color: [0.88, 0.45, 0.15], priority: 10 },
  { id: 'hotel', label: '住宿', color: [0.55, 0.35, 0.72], priority: 11 },
  { id: 'bank', label: '银行', color: [0.3, 0.55, 0.32], priority: 12 },
  { id: 'atm', label: 'ATM', color: [0.2, 0.5, 0.55], priority: 13 },
  { id: 'shopping', label: '购物', color: [0.75, 0.3, 0.5], priority: 14 },
  { id: 'aerodrome', label: '机场', color: [0.2, 0.45, 0.85], priority: -20 },
]

const BY_ID = new Map(ICON_DEFINITIONS.map((row) => [row.id, row]))

const CLASS_TO_ICON: Record<string, IconId> = {
  hospital: 'hospital',
  clinic: 'hospital',
  doctors: 'hospital',
  pharmacy: 'pharmacy',
  bus: 'transport',
  bus_stop: 'transport',
  railway: 'transport',
  tram_stop: 'transport',
  subway: 'transport',
  fuel: 'fuel',
  charging_station: 'fuel',
  parking: 'parking',
  motorcycle_parking: 'parking',
  bicycle_parking: 'parking',
  police: 'police',
  drinking_water: 'water',
  water: 'water',
  toilets: 'toilet',
  toilet: 'toilet',
  post: 'post',
  post_box: 'post',
  attraction: 'tourism',
  art_gallery: 'tourism',
  viewpoint: 'tourism',
  museum: 'tourism',
  restaurant: 'eat',
  cafe: 'eat',
  fast_food: 'eat',
  bar: 'eat',
  pub: 'eat',
  hotel: 'hotel',
  lodging: 'hotel',
  guest_house: 'hotel',
  bank: 'bank',
  atm: 'atm',
  shop: 'shopping',
  clothing_store: 'shopping',
  gift: 'shopping',
  jewelry: 'shopping',
  supermarket: 'shopping',
  grocery: 'shopping',
  bakery: 'shopping',
  ferry_terminal: 'transport',
  aerodrome: 'aerodrome',
  airport: 'aerodrome',
}

const AERODROME_LABEL_MIN_ZOOM = 8
const AEROWAY_MIN_ZOOM = 10
const DEFAULT_POI_MIN_ZOOM = 16

const ICON_MIN_ZOOM: Readonly<Record<IconId, number>> = {
  hospital: 14,
  pharmacy: 16,
  transport: 14,
  fuel: 14,
  parking: 16,
  police: 17,
  water: 16,
  toilet: 18,
  post: 17,
  tourism: 14,
  eat: 15,
  hotel: 16,
  bank: 16,
  atm: 18,
  shopping: 16,
  aerodrome: AERODROME_LABEL_MIN_ZOOM,
}

const SOURCE_MIN_ZOOM: Readonly<Record<string, number>> = {
  'railway:station': 12,
  'railway:halt': 13,
  'bus:bus_station': 13,
  'railway:tram_stop': 14,
  'bus:bus_stop': 16,
  'museum:museum': 13,
  'tourism:attraction': 14,
  'tourism:viewpoint': 14,
  'tourism:information': 15,
  'art_gallery:artwork': 15,
  'art_gallery:gallery': 15,
  'fuel:charging_station': 14,
  'shop:mall': 14,
}

export interface IconCandidate {
  id: string
  icon: IconId
  x: number
  y: number
  priority: number
  /** Organic Maps 同类符号的最小中心距离（CSS 像素）。 */
  minDistance?: number
}

export interface IconBox extends IconCandidate {
  appearedAt?: number
  opacity?: number
  left: number
  top: number
  size: number
}

export interface IconProjection {
  (point: VectorPoint, extent: number): { x: number; y: number }
}

/** 只保留可映射的 POI 类别，避免护柱、垃圾桶等噪声要素占满视口。 */
export function collectIconCandidates(
  layers: readonly VectorTileLayer[],
  project: IconProjection,
  zoom: number,
): IconCandidate[] {
  if (zoom < AERODROME_LABEL_MIN_ZOOM) return []
  const hasAerodromeLabels = layers.some(
    (layer) => layer.name === 'aerodrome_label'
      && layer.features.some((feature) => feature.type === 'point'),
  )
  const candidates: IconCandidate[] = []
  for (const layer of layers) {
    const aerodromeLabel = layer.name === 'aerodrome_label'
    const aeroway = layer.name === 'aeroway'
    if (!aerodromeLabel && !aeroway && layer.name !== 'poi') continue
    if (aerodromeLabel && zoom < AERODROME_LABEL_MIN_ZOOM) continue
    if (aeroway && (zoom < AEROWAY_MIN_ZOOM || hasAerodromeLabels)) continue
    layer.features.forEach((feature, index) => {
      const icon = aerodromeLabel
        ? 'aerodrome'
        : aeroway
          ? aerodromeIconFor(feature.properties)
          : iconFor(feature.properties)
      if (!icon) return
      if (
        !aerodromeLabel
        && !aeroway
        && zoom < featureMinZoom(feature.properties, icon)
      ) {
        return
      }
      const point = iconAnchor(feature.type, feature.geometry)
      if (!point) return
      const screen = project(point, layer.extent)
      candidates.push({
        id: `poi:${feature.id ?? index}`,
        icon,
        x: screen.x,
        y: screen.y,
        priority: priorityFor(feature.properties, icon, index),
        minDistance: sourceMinDistance(feature.properties, zoom),
      })
    })
  }
  return candidates
}

function aerodromeIconFor(
  properties: Record<string, unknown>,
): IconId | null {
  return iconFor(properties) === 'aerodrome' ? 'aerodrome' : null
}

function iconAnchor(
  type: VectorTileLayer['features'][number]['type'],
  geometry: VectorPoint[][],
): VectorPoint | null {
  if (type === 'point') return geometry[0]?.[0] ?? null
  if (type !== 'polygon') return null
  const points = geometry.flat()
  if (points.length === 0) return null
  const xs = points.map((point) => point[0])
  const ys = points.map((point) => point[1])
  return [
    (Math.min(...xs) + Math.max(...xs)) / 2,
    (Math.min(...ys) + Math.max(...ys)) / 2,
  ]
}

export function iconFor(
  properties: Record<string, unknown>,
): IconId | null {
  const className = properties.class
  if (typeof className === 'string' && CLASS_TO_ICON[className]) {
    return CLASS_TO_ICON[className]
  }
  const subclass = properties.subclass
  if (typeof subclass === 'string' && CLASS_TO_ICON[subclass]) {
    return CLASS_TO_ICON[subclass]
  }
  return null
}

function featureMinZoom(
  properties: Record<string, unknown>,
  icon: IconId,
): number {
  const source = [
    String(properties.class || ''),
    String(properties.subclass || ''),
  ].join(':')
  return SOURCE_MIN_ZOOM[source]
    ?? ICON_MIN_ZOOM[icon]
    ?? DEFAULT_POI_MIN_ZOOM
}

function sourceMinDistance(
  properties: Record<string, unknown>,
  zoom: number,
): number | undefined {
  const className = String(properties.class || '')
  if (
    zoom < 16
    && ['restaurant', 'fast_food', 'bar', 'beer'].includes(className)
  ) {
    return 28
  }
  return undefined
}

export function iconDefinition(id: IconId): IconDefinition {
  return BY_ID.get(id) ?? ICON_DEFINITIONS[0]
}

function priorityFor(
  properties: Record<string, unknown>,
  icon: IconId,
  index: number,
): number {
  const rank = typeof properties.rank === 'number'
    ? properties.rank
    : icon === 'aerodrome' ? 0 : 9
  return rank * 100 + iconDefinition(icon).priority + index * 0.001
}
