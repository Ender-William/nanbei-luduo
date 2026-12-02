/**
 * 2D Web Mercator 相机。
 *
 * bearing/pitch 先作为相机状态保留，首版投影只实现 bearing 旋转；
 * 3D/倾斜投影由后续 renderer 扩展，不能用未验证的假 3D 欺骗交互。
 */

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

const DEG_TO_RAD = Math.PI / 180
const TILE_SIZE_PX = 256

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
    const dx = (worldX - centerX) * scale
    const dy = (worldY - centerY) * scale
    const rotated = rotate(dx, dy, this.view.bearing * DEG_TO_RAD)

    return [
      viewport.width / 2 + rotated[0],
      viewport.height / 2 + rotated[1],
    ]
  }

  unproject(point: readonly [number, number], viewport: Viewport): LonLat {
    const [centerX, centerY] = lonLatToWorld(this.view.center)
    const dx = point[0] - viewport.width / 2
    const dy = point[1] - viewport.height / 2
    const rotated = rotate(dx, dy, -this.view.bearing * DEG_TO_RAD)
    const scale = TILE_SIZE_PX * 2 ** this.view.zoom
    const world: readonly [number, number] = [
      centerX + rotated[0] / scale,
      centerY + rotated[1] / scale,
    ]
    return worldToLonLat([normalizeWorldX(world[0]), world[1]])
  }

  /** 按屏幕像素平移相机；正值表示把地图内容向右/下拖动。 */
  panByPixels(dx: number, dy: number): void {
    const scale = TILE_SIZE_PX * 2 ** this.view.zoom
    const rotated = rotate(dx, dy, -this.view.bearing * DEG_TO_RAD)
    const [centerX, centerY] = lonLatToWorld(this.view.center)
    const center = worldToLonLat([
      normalizeWorldX(centerX - rotated[0] / scale),
      clamp(centerY - rotated[1] / scale, 0, 1),
    ])
    this.setView({ center })
  }

  zoomBy(delta: number): void {
    this.setView({ zoom: this.view.zoom + delta })
  }
}

function normalizeView(view: ViewState): ViewState {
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
  const halfWidth = (viewport.width * cosine + viewport.height * sine) / scale
  const halfHeight = (viewport.width * sine + viewport.height * cosine) / scale
  return { minX: x - halfWidth, minY: y - halfHeight,
    maxX: x + halfWidth, maxY: y + halfHeight }
}
