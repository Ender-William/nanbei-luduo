/**
 * 本地点/线网络覆盖层的屏幕三角形构造。
 *
 * 时间轴传播边和节点复用该模块；输入为 WGS84，输出为屏幕三角形，
 * 由浏览器 WebGL2 渲染，不产生服务端图片。
 */

import type {
  RGBA,
  ScreenFillTriangle,
  ScreenFillViewport,
  ScreenPoint,
} from './geo-fill.ts'

export interface NetworkEdge {
  coordinates: readonly (readonly [number, number])[]
  width: number
  color: RGBA
}

export interface NetworkPoint {
  lon: number
  lat: number
  radius: number
  fill: RGBA
  stroke?: RGBA
  strokeWidth?: number
}

const CIRCLE_SEGMENTS = 16

/**
 * 将网络边和节点投影为屏幕三角形。
 *
 * 边使用逐段四边形近似粗线，并在顶点补圆形接头；节点支持描边。
 */
export function buildNetworkTriangles(
  edges: readonly NetworkEdge[],
  points: readonly NetworkPoint[],
  project: (lon: number, lat: number) => ScreenPoint | null,
  viewport?: ScreenFillViewport,
): ScreenFillTriangle[] {
  const triangles: ScreenFillTriangle[] = []
  const bounds = viewportBounds(viewport)
  for (const edge of edges) {
    const projected: ScreenPoint[] = []
    for (const coordinate of edge.coordinates) {
      const point = project(coordinate[0], coordinate[1])
      if (point && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
        projected.push(point)
      }
    }
    for (let index = 0; index + 1 < projected.length; index += 1) {
      pushSegment(
        triangles,
        projected[index],
        projected[index + 1],
        edge.width,
        edge.color,
        bounds,
      )
    }
    if (edge.width > 0.5) {
      for (const point of projected) {
        if (insideBounds(point, bounds)) {
          pushCircle(
            triangles,
            point[0],
            point[1],
            edge.width / 2,
            edge.color,
          )
        }
      }
    }
  }
  for (const point of points) {
    const screen = project(point.lon, point.lat)
    if (!screen || !insideBounds(screen, bounds)) continue
    const strokeWidth = Math.max(0, point.strokeWidth ?? 0)
    if (point.stroke && strokeWidth > 0) {
      pushCircle(
        triangles,
        screen[0],
        screen[1],
        point.radius + strokeWidth,
        point.stroke,
      )
    }
    pushCircle(
      triangles,
      screen[0],
      screen[1],
      Math.max(0.5, point.radius),
      point.fill,
    )
  }
  return triangles
}

function pushSegment(
  output: ScreenFillTriangle[],
  start: ScreenPoint,
  end: ScreenPoint,
  width: number,
  color: RGBA,
  bounds: Bounds | null,
): void {
  if (!insideSegmentBounds(start, end, bounds)) return
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const length = Math.hypot(dx, dy)
  if (length < 0.25) return
  const half = Math.max(0.5, width) / 2
  const nx = (-dy / length) * half
  const ny = (dx / length) * half
  const a = [start[0] + nx, start[1] + ny] as ScreenPoint
  const b = [start[0] - nx, start[1] - ny] as ScreenPoint
  const c = [end[0] - nx, end[1] - ny] as ScreenPoint
  const d = [end[0] + nx, end[1] + ny] as ScreenPoint
  output.push({ points: [a, b, c], color })
  output.push({ points: [a, c, d], color })
}

function pushCircle(
  output: ScreenFillTriangle[],
  centerX: number,
  centerY: number,
  radius: number,
  color: RGBA,
): void {
  for (let index = 0; index < CIRCLE_SEGMENTS; index += 1) {
    const angle0 = (index / CIRCLE_SEGMENTS) * Math.PI * 2
    const angle1 = ((index + 1) / CIRCLE_SEGMENTS) * Math.PI * 2
    output.push({
      points: [
        [centerX, centerY],
        [
          centerX + Math.cos(angle0) * radius,
          centerY + Math.sin(angle0) * radius,
        ],
        [
          centerX + Math.cos(angle1) * radius,
          centerY + Math.sin(angle1) * radius,
        ],
      ],
      color,
    })
  }
}

interface Bounds {
  width: number
  height: number
  margin: number
}

function viewportBounds(viewport?: ScreenFillViewport): Bounds | null {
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

function insideBounds(point: ScreenPoint, bounds: Bounds | null): boolean {
  if (!bounds) return true
  return point[0] >= -bounds.margin
    && point[1] >= -bounds.margin
    && point[0] <= bounds.width + bounds.margin
    && point[1] <= bounds.height + bounds.margin
}

function insideSegmentBounds(
  start: ScreenPoint,
  end: ScreenPoint,
  bounds: Bounds | null,
): boolean {
  if (!bounds) return true
  const minX = Math.min(start[0], end[0])
  const maxX = Math.max(start[0], end[0])
  const minY = Math.min(start[1], end[1])
  const maxY = Math.max(start[1], end[1])
  return maxX >= -bounds.margin
    && maxY >= -bounds.margin
    && minX <= bounds.width + bounds.margin
    && minY <= bounds.height + bounds.margin
}
