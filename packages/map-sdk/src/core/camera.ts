/** Web Mercator 正交相机。倾角作用于旋转后的屏幕纵轴。 */

import {
  MAX_LATITUDE,
  MAX_ZOOM,
  MIN_ZOOM,
  clamp,
  lonLatToWorld,
  normalizeLongitude,
  normalizeWorldX,
  worldToLonLat,
  type LonLat,
  type WorldRect,
} from './mercator.ts'

export interface ViewState {
  center: LonLat
  zoom: number
  bearing: number
  pitch: number
}

export interface Viewport {
  width: number
  height: number
}

export type MapBounds = readonly [west: number, south: number, east: number, north: number]
export interface FitBoundsOptions {
  /** CSS 像素，可统一指定，也可为侧栏等宿主控件分别留白。 */
  padding?: number | Partial<Record<'left' | 'right' | 'top' | 'bottom', number>>
  maxZoom?: number
}

function contentBox(viewport: Viewport, padding: FitBoundsOptions['padding'] = 0) {
  const { left = 0, right = 0, top = 0, bottom = 0 } = typeof padding === 'number'
    ? { left: padding, right: padding, top: padding, bottom: padding } : padding
  const width = viewport.width - left - right
  const height = viewport.height - top - bottom
  if (![left, right, top, bottom, width, height].every(Number.isFinite)
    || Math.min(left, right, top, bottom) < 0 || width <= 0 || height <= 0) {
    throw new RangeError('留白必须为非负像素，且不能占满视口')
  }
  return { width, height, dx: (left - right) / 2, dy: (top - bottom) / 2 }
}

const DEG_TO_RAD = Math.PI / 180
const TILE_SIZE_PX = 256

export function pitchScale(view: ViewState): number {
  return Math.cos(view.pitch * DEG_TO_RAD)
}

export class Camera {
  private view: ViewState

  constructor(view: ViewState) {
    this.view = normalizeView(view)
  }

  getView(): ViewState {
    return {
      ...this.view,
      center: [...this.view.center] as LonLat,
    }
  }

  setView(patch: Partial<ViewState>): void {
    this.view = normalizeView({ ...this.view, ...patch })
  }

  project(point: LonLat, viewport: Viewport): [number, number] {
    const [worldX, worldY] = lonLatToWorld(point)
    const [centerX, centerY] = lonLatToWorld(this.view.center)
    const scale = TILE_SIZE_PX * 2 ** this.view.zoom
    const dx = ((point[0] === 180 ? 1 : worldX) - centerX) * scale
    const dy = (worldY - centerY) * scale
    const rotated = rotate(dx, dy, this.view.bearing * DEG_TO_RAD)

    return [
      viewport.width / 2 + rotated[0],
      viewport.height / 2 + rotated[1] * pitchScale(this.view),
    ]
  }

  unproject(point: readonly [number, number], viewport: Viewport): LonLat {
    const [centerX, centerY] = lonLatToWorld(this.view.center)
    const dx = point[0] - viewport.width / 2
    const dy = point[1] - viewport.height / 2
    const rotated = rotate(dx, dy / pitchScale(this.view), -this.view.bearing * DEG_TO_RAD)
    const scale = TILE_SIZE_PX * 2 ** this.view.zoom
    const world: readonly [number, number] = [
      centerX + rotated[0] / scale,
      centerY + rotated[1] / scale,
    ]
    return worldToLonLat([normalizeWorldX(world[0]), world[1]])
  }

  /** 按屏幕像素平移相机；正值表示把地图内容向右/下拖动。 */
  panByPixels(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new RangeError('平移距离必须是有限数值')
    const scale = TILE_SIZE_PX * 2 ** this.view.zoom
    const rotated = rotate(dx, dy / pitchScale(this.view), -this.view.bearing * DEG_TO_RAD)
    const [centerX, centerY] = lonLatToWorld(this.view.center)
    const center = worldToLonLat([
      normalizeWorldX(centerX - rotated[0] / scale),
      clamp(centerY - rotated[1] / scale, 0, 1),
    ])
    this.setView({ center })
  }

  /** 固定 CSS 像素下的地理位置。双指缩放时目标中点可同时移动。 */
  zoomAt(delta: number, from: readonly [number, number], viewport: Viewport, to = from): void {
    if (![delta, ...from, ...to, viewport.width, viewport.height].every(Number.isFinite)) {
      throw new RangeError('缩放幅度和锚点必须是有限数值')
    }
    const zoom = clamp(this.view.zoom + delta, MIN_ZOOM, MAX_ZOOM)
    const ratio = 2 ** (zoom - this.view.zoom)
    const dx = to[0] - from[0] + (from[0] - viewport.width / 2) * (1 - ratio)
    const dy = to[1] - from[1] + (from[1] - viewport.height / 2) * (1 - ratio)
    const next = new Camera({ ...this.view, zoom })
    if (dx || dy) next.panByPixels(dx, dy)
    this.view = next.view
  }

  /** 在当前方位角和倾角下适配地理范围。边界参数采用西、南、东、北顺序。 */
  fitBounds(bounds: MapBounds, viewport: Viewport, options: FitBoundsOptions = {}): void {
    const [west, south, east, north] = bounds
    const maxZoom = options.maxZoom ?? MAX_ZOOM
    if (![west, south, east, north, maxZoom].every(Number.isFinite) || west < -180 || east > 180
      || west > east || south < -90 || north > 90 || south > north || maxZoom < MIN_ZOOM) {
      throw new RangeError('无效的地理范围或最大缩放级别')
    }
    const box = contentBox(viewport, options.padding)
    const top = lonLatToWorld([0, north])[1], bottom = lonLatToWorld([0, south])[1]
    const dx = (east - west) / 360, dy = bottom - top
    const angle = this.view.bearing * DEG_TO_RAD
    const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle))
    const width = (dx * cos + dy * sin) * TILE_SIZE_PX
    const height = (dx * sin + dy * cos) * TILE_SIZE_PX * pitchScale(this.view)
    const zoom = Math.min(maxZoom, Math.log2(Math.min(box.width / width, box.height / height)))
    const center = worldToLonLat([(west + east + 360) / 720, (top + bottom) / 2])
    const next = new Camera({ ...this.view, center, zoom })
    if (box.dx || box.dy) next.panByPixels(box.dx, box.dy)
    this.view = next.view
  }

  zoomBy(delta: number): void {
    this.setView({ zoom: this.view.zoom + delta })
  }
}

function normalizeView(view: ViewState): ViewState {
  if (![view.center[0], view.center[1], view.pitch, view.zoom].every(Number.isFinite)) {
    throw new RangeError('中心坐标、倾角和缩放级别必须是有限数值')
  }
  return {
    center: [
      normalizeLongitude(view.center[0]),
      clamp(view.center[1], -MAX_LATITUDE, MAX_LATITUDE),
    ],
    zoom: clamp(view.zoom, MIN_ZOOM, MAX_ZOOM),
    bearing: normalizeBearing(view.bearing),
    pitch: clamp(view.pitch, 0, 85),
  }
}

function normalizeBearing(bearing: number): number {
  if (!Number.isFinite(bearing)) {
    throw new Error('bearing 必须是有限数值')
  }
  return ((bearing % 360) + 360) % 360
}

function rotate(
  x: number,
  y: number,
  radians: number,
): [number, number] {
  const cosine = Math.cos(radians)
  const sine = Math.sin(radians)
  return [
    x * cosine - y * sine,
    x * sine + y * cosine,
  ]
}

export function viewportBounds(view: ViewState, viewport: Viewport): WorldRect {
  const [x, y] = lonLatToWorld(view.center)
  const radians = view.bearing * Math.PI / 180
  const cosine = Math.abs(Math.cos(radians))
  const sine = Math.abs(Math.sin(radians))
  const scale = TILE_SIZE_PX * 2 ** view.zoom * 2
  const height = viewport.height / pitchScale(view)
  const halfWidth = (viewport.width * cosine + height * sine) / scale
  const halfHeight = (viewport.width * sine + height * cosine) / scale
  return { minX: x - halfWidth, minY: y - halfHeight,
    maxX: x + halfWidth, maxY: y + halfHeight }
}
