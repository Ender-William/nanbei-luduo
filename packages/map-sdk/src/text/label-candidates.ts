/** 从矢量瓦片点要素中提取可显示的地名/POI 标签候选。 */

import type {
  VectorPoint,
  VectorTileLayer,
} from '../core/vector-tile.ts'
import type { LabelInput } from './label-layout.ts'
import type { LabelTone } from './label-style.ts'
import { LABEL_BASE_FONT_SIZE_CSS } from './label-measure.ts'
import { resolveRoadClass } from '../style/line-style.ts'
import {
  labelPathLength,
  orientPathForReading,
  sampleLabelPath,
  type PathLabelPoint,
} from './path-label.ts'

export interface LabelProjection {
  /** 把瓦片局部的 [0, extent] 坐标投影为 CSS 屏幕坐标。 */
  (point: VectorPoint, extent: number): { x: number; y: number }
}

export interface LineLabelViewport {
  width: number
  height: number
}

const NAME_KEYS = [
  'name:zh',
  'name:zh-Hans',
  'name',
  'name_en',
  'name_int',
  'name:latin',
] as const

const CLASS_PRIORITY: Record<string, number> = {
  capital: 0,
  city: 1,
  town: 2,
  suburb: 3,
  village: 4,
  hamlet: 5,
  neighbourhood: 6,
  quarter: 7,
}

const MIN_ZOOM: Record<string, number> = {
  capital: 6,
  country: 3,
  state: 6,
  city: 7,
  town: 9,
  suburb: 10,
  village: 11,
  hamlet: 13,
  locality: 13,
  neighbourhood: 13,
  quarter: 13,
  farm: 14,
  isolated_dwelling: 14,
}

const POI_FULL_LABEL_MIN_ZOOM = 16
const LOW_ZOOM_POI_LABEL_MAX_RANK = 2
const POI_LABEL_FONT_SIZE = 10
const DEFAULT_ROAD_LABEL_FONT_SIZE = 10
const DEFAULT_ROAD_LABEL_MIN_ZOOM = 15
const MIN_LABEL_PATH_LENGTH = 24
const MAX_LABEL_PATH_TURN_DEGREES = 55
const PATH_VIEWPORT_MARGIN = 8
const PATH_JOIN_TOLERANCE = 0.001
const PLACE_FONT_SIZES: Record<string, ReadonlyArray<readonly [number, number]>> = {
  capital: [[13, 14], [9, 13], [8, 11], [7, 11], [4, 10]],
  country: [[9, 21], [8, 19], [7, 17], [6, 15], [5, 13], [4, 12], [3, 10]],
  state: [[8, 12], [6, 11]],
  city: [[13, 14], [12, 13], [11, 12], [9, 11], [7, 10]],
  town: [[13, 14], [12, 12], [11, 11], [9, 10]],
  suburb: [[14, 14], [13, 12], [12, 10], [11, 11], [10, 10]],
  village: [[13, 12], [12, 11], [11, 10]],
  hamlet: [[13, 10]],
  locality: [[13, 10]],
  neighbourhood: [[13, 10]],
  quarter: [[13, 10]],
  farm: [[14, 10]],
  isolated_dwelling: [[14, 10]],
}

const POI_CLASSES = new Set([
  'tourism', 'hotel', 'food', 'eat', 'hospital', 'pharmacy',
  'bank', 'atm', 'transport', 'fuel', 'parking', 'shopping',
  'toilet', 'police', 'post', 'drinking_water', 'water',
])

/**
 * 按当前缩放收集可显示标签。只处理点要素，名称优先中文，其次通用
 * name/en；相邻瓦片的重复地名由 layoutLabels 统一去重。
 */
export function collectLabelCandidates(
  layers: readonly VectorTileLayer[],
  project: LabelProjection,
  zoom: number,
): LabelInput[] {
  const candidates: LabelInput[] = []
  for (const layer of layers) {
    if (layer.name !== 'place' && layer.name !== 'poi') continue
    layer.features.forEach((feature, index) => {
      if (feature.type !== 'point') return
      const point = feature.geometry[0]?.[0]
      if (!point) return
      const text = pickLabelName(feature.properties)
      if (!text) return
      if (zoom < minZoomFor(feature.properties, layer.name)) return
      if (!shouldShowPoiLabel(feature.properties, layer.name, zoom)) return
      const screen = project(point, layer.extent)
      candidates.push({
        id: `${layer.name}:${feature.id ?? index}`,
        text,
        x: screen.x,
        y: screen.y,
        priority: priorityFor(feature.properties, layer.name, index),
        scale: labelScaleFor(feature.properties, layer.name, zoom),
        tone: semanticToneFor(feature.properties, layer.name),
      })
    })
  }
  return candidates
}

const ROAD_PRIORITY: Record<string, number> = {
  motorway: 0,
  trunk: 1,
  primary: 2,
  secondary: 3,
  tertiary: 4,
  residential: 5,
  unclassified: 6,
}

const MAJOR_ROAD_LABEL_CLASSES = new Set([
  'motorway',
  'trunk',
])

const MINOR_ROAD_LABEL_CLASSES = new Set([
  'bridleway',
  'construction',
  'cycleway',
  'footway',
  'living_street',
  'path',
  'pedestrian',
  'service',
  'steps',
  'track',
])

const LOW_ZOOM_MINOR_LABEL_CLASSES = new Set([
  'residential',
  'road',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
])

const ROAD_FONT_SIZES: Record<
  string,
  ReadonlyArray<readonly [number, number]>
> = {
  motorway: [[10, 11], [12, 12], [14, 14]],
  trunk: [[10, 11], [12, 12], [14, 14]],
  motorway_link: [[10, 10], [14, 11], [16, 12]],
  trunk_link: [[10, 10], [14, 11], [16, 12]],
  primary: [[10, 10], [14, 13], [16, 14]],
  primary_link: [[11, 10], [16, 12]],
  secondary: [[10, 10], [14, 11], [16, 14]],
  secondary_link: [[16, 12]],
  tertiary: [[12, 10], [16, 12]],
  tertiary_link: [[18, 12]],
  unclassified: [[13, 10], [16, 12]],
  residential: [[13, 10], [16, 12]],
  road: [[14, 10], [16, 12]],
  living_street: [[14, 10], [18, 12]],
  pedestrian: [[14, 10], [18, 12]],
  service: [[16, 10], [18, 12]],
  path: [[15, 8], [16, 9], [18, 10]],
  track: [[15, 8], [16, 9], [18, 10]],
  bridleway: [[15, 8], [16, 9], [18, 10]],
  construction: [[15, 8], [16, 9], [18, 10]],
  footway: [[15, 8], [16, 9], [18, 10]],
  steps: [[16, 9], [18, 10]],
  cycleway: [[15, 8], [16, 9], [18, 10]],
}

/**
 * 道路名标签：取可见线段中最长的一段，把文字放在其中点并沿线段旋转。
 */
export function collectLineLabelCandidates(
  layers: readonly VectorTileLayer[],
  project: LabelProjection,
  zoom: number,
  viewport: LineLabelViewport,
): LabelInput[] {
  const candidates: LabelInput[] = []
  for (const layer of layers) {
    if (layer.name !== 'transportation_name') continue
    layer.features.forEach((feature, index) => {
      if (feature.type !== 'line') return
      const className = resolveRoadClass(feature.properties)
      const scale = roadLabelScaleFor(className, zoom)
      if (scale === null) return
      const text = pickLabelName(feature.properties)
      if (!text) return
      const anchor = bestLabelPath(
        feature.geometry,
        layer.extent,
        project,
        viewport,
      )
      if (!anchor) return
      candidates.push({
        id: `road:${feature.id ?? index}`,
        text,
        x: anchor.x,
        y: anchor.y,
        priority: 5000 + (ROAD_PRIORITY[className] ?? 9) * 100
          + index * 0.01,
        rotation: anchor.angle,
        scale,
        tone: roadLabelTone(className, zoom),
        placement: 'center',
        path: anchor.path,
      })
    })
  }
  return candidates
}

function roadLabelTone(className: string, zoom: number): LabelTone {
  if (zoom >= 14 && MAJOR_ROAD_LABEL_CLASSES.has(className)) {
    return 'road-major'
  }
  if (
    MINOR_ROAD_LABEL_CLASSES.has(className)
    || (zoom <= 13 && LOW_ZOOM_MINOR_LABEL_CLASSES.has(className))
  ) {
    return 'road-minor'
  }
  return 'road'
}

interface LabelPathCandidate {
  x: number
  y: number
  angle: number
  path: readonly PathLabelPoint[]
  length: number
}

function bestLabelPath(
  geometry: VectorPoint[][],
  extent: number,
  project: LabelProjection,
  viewport: LineLabelViewport,
): LabelPathCandidate | null {
  let best: LabelPathCandidate | null = null
  for (const line of geometry) {
    best = betterPath(
      best,
      bestPathInLine(line, extent, project, viewport),
    )
  }
  return best
}

function bestPathInLine(
  line: VectorPoint[],
  extent: number,
  project: LabelProjection,
  viewport: LineLabelViewport,
): readonly PathLabelPoint[] {
  let best: readonly PathLabelPoint[] = []
  let run: PathLabelPoint[] = []
  for (let index = 1; index < line.length; index += 1) {
    const clipped = clipSegment(
      project(line[index - 1], extent),
      project(line[index], extent),
      viewport,
    )
    if (!clipped) {
      best = longerPath(best, run)
      run = []
      continue
    }
    const { start, end } = clipped
    if (Math.hypot(end.x - start.x, end.y - start.y) < 1) continue
    if (run.length === 0) {
      run = [start, end]
      continue
    }
    const previous = run[run.length - 1]
    if (Math.hypot(previous.x - start.x, previous.y - start.y)
      > PATH_JOIN_TOLERANCE
      || turnDegrees(previous, start, end) > MAX_LABEL_PATH_TURN_DEGREES) {
      best = longerPath(best, run)
      run = [start, end]
    } else {
      run.push(end)
    }
  }
  return longerPath(best, run)
}

function longerPath(
  current: readonly PathLabelPoint[],
  candidate: readonly PathLabelPoint[],
): readonly PathLabelPoint[] {
  return labelPathLength(candidate) > labelPathLength(current)
    ? candidate
    : current
}

function betterPath(
  current: LabelPathCandidate | null,
  path: readonly PathLabelPoint[],
): LabelPathCandidate | null {
  const oriented = orientPathForReading(path)
  const length = labelPathLength(oriented)
  if (length < MIN_LABEL_PATH_LENGTH || (current && length <= current.length)) {
    return current
  }
  const anchor = sampleLabelPath(oriented, length / 2)
  if (!anchor) return current
  return {
    x: anchor.x,
    y: anchor.y,
    angle: anchor.angle,
    path: oriented,
    length,
  }
}

function clipSegment(
  start: PathLabelPoint,
  end: PathLabelPoint,
  viewport: LineLabelViewport,
): { start: PathLabelPoint; end: PathLabelPoint } | null {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const bounds = {
    minX: PATH_VIEWPORT_MARGIN,
    minY: PATH_VIEWPORT_MARGIN,
    maxX: viewport.width - PATH_VIEWPORT_MARGIN,
    maxY: viewport.height - PATH_VIEWPORT_MARGIN,
  }
  const interval = { start: 0, end: 1 }
  if (!clipBoundary(-dx, start.x - bounds.minX, interval)
    || !clipBoundary(dx, bounds.maxX - start.x, interval)
    || !clipBoundary(-dy, start.y - bounds.minY, interval)
    || !clipBoundary(dy, bounds.maxY - start.y, interval)) {
    return null
  }
  return {
    start: {
      x: start.x + dx * interval.start,
      y: start.y + dy * interval.start,
    },
    end: {
      x: start.x + dx * interval.end,
      y: start.y + dy * interval.end,
    },
  }
}

function clipBoundary(
  direction: number,
  distance: number,
  interval: { start: number; end: number },
): boolean {
  if (Math.abs(direction) < 1e-9) return distance >= 0
  const ratio = distance / direction
  if (direction < 0) {
    if (ratio > interval.end) return false
    interval.start = Math.max(interval.start, ratio)
  } else {
    if (ratio < interval.start) return false
    interval.end = Math.min(interval.end, ratio)
  }
  return interval.start <= interval.end
}

function turnDegrees(
  before: PathLabelPoint,
  corner: PathLabelPoint,
  after: PathLabelPoint,
): number {
  const left = Math.atan2(corner.y - before.y, corner.x - before.x)
  const right = Math.atan2(after.y - corner.y, after.x - corner.x)
  let difference = (right - left) * 180 / Math.PI
  while (difference > 180) difference -= 360
  while (difference < -180) difference += 360
  return Math.abs(difference)
}

export function pickLabelName(
  properties: Record<string, unknown>,
): string | null {
  for (const key of NAME_KEYS) {
    const value = properties[key]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || text.length > 48) continue
    if (/^[\d\s.-]+$/.test(text)) continue
    return primarySlashName(text)
  }
  return null
}

/** 双语名只取首段，避免 “摩纳哥/摩納哥” 这类标签过长。 */
function primarySlashName(text: string): string {
  const parts = text.split('/').map((part) => part.trim()).filter(Boolean)
  if (parts.length < 2) return text
  return parts[0]
}

export function minZoomFor(
  properties: Record<string, unknown>,
  layerName: string,
): number {
  if (properties.capital) return 6
  const className = classOf(properties)
  if (layerName === 'poi' || POI_CLASSES.has(className)) return 15
  return MIN_ZOOM[className] ?? 13
}

function shouldShowPoiLabel(
  properties: Record<string, unknown>,
  layerName: string,
  zoom: number,
): boolean {
  if (layerName !== 'poi' || zoom >= POI_FULL_LABEL_MIN_ZOOM) return true
  const rank = Number(properties.rank)
  return !Number.isFinite(rank) || rank <= LOW_ZOOM_POI_LABEL_MAX_RANK
}

function priorityFor(
  properties: Record<string, unknown>,
  layerName: string,
  index: number,
): number {
  const className = classOf(properties)
  const classPriority = properties.capital
    ? 0
    : CLASS_PRIORITY[className] ?? (layerName === 'poi' ? 20 : 12)
  const rank = typeof properties.rank === 'number'
    ? properties.rank
    : 99
  return classPriority * 1000 + rank + index * 0.001
}

function labelScaleFor(
  properties: Record<string, unknown>,
  layerName: string,
  zoom: number,
): number {
  if (layerName === 'poi') {
    return POI_LABEL_FONT_SIZE / LABEL_BASE_FONT_SIZE_CSS
  }
  if (layerName !== 'place') return 1
  const className = properties.capital ? 'capital' : classOf(properties)
  return fontSizeForPlace(className, zoom) / LABEL_BASE_FONT_SIZE_CSS
}

function roadLabelScaleFor(className: string, zoom: number): number | null {
  const sizes = ROAD_FONT_SIZES[className]
  if (!sizes) {
    return zoom < DEFAULT_ROAD_LABEL_MIN_ZOOM
      ? null
      : DEFAULT_ROAD_LABEL_FONT_SIZE / LABEL_BASE_FONT_SIZE_CSS
  }
  let fontSize: number | null = null
  for (const [minimumZoom, size] of sizes) {
    if (zoom < minimumZoom) break
    fontSize = size
  }
  return fontSize === null ? null : fontSize / LABEL_BASE_FONT_SIZE_CSS
}

function semanticToneFor(
  properties: Record<string, unknown>,
  layerName: string,
): LabelTone {
  const className = classOf(properties)
  if (layerName === 'poi' || POI_CLASSES.has(className)) return 'poi'
  if (className === 'country' || className === 'state') return 'country'
  if (
    className === 'suburb'
    || className === 'village'
    || className === 'hamlet'
    || className === 'locality'
    || className === 'neighbourhood'
    || className === 'quarter'
    || className === 'farm'
    || className === 'isolated_dwelling'
  ) {
    return 'district'
  }
  return 'city'
}

function fontSizeForPlace(className: string, zoom: number): number {
  const sizes = PLACE_FONT_SIZES[className]
  if (!sizes) return LABEL_BASE_FONT_SIZE_CSS
  const match = sizes.find(([minimumZoom]) => zoom >= minimumZoom)
  return match?.[1]
    ?? sizes[sizes.length - 1]?.[1]
    ?? LABEL_BASE_FONT_SIZE_CSS
}

function classOf(properties: Record<string, unknown>): string {
  const value = properties.class ?? properties.subclass
  return typeof value === 'string' ? value : ''
}
