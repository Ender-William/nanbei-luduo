/** 把折线转换为 WebGL 屏幕空间描边三角形。 */

import type { VectorPoint } from '../core/vector-tile.ts'

export type StrokeColor = readonly [
  number,
  number,
  number,
  number,
]

/** 位置 2 + 颜色 4 + 法线 2 + CSS 半线宽 1。 */
export const STROKE_FLOATS_PER_VERTEX = 9

const JOIN_SEGMENTS = 8
const FULL_CIRCLE = Math.PI * 2

/**
 * 追加圆角连接与逐段四边形。
 *
 * 顶点保存折线法线和半线宽，由 WebGL 顶点着色器在屏幕空间扩张，
 * 因此线宽不会随瓦片局部坐标或相机缩放发生坐标单位失真。
 *
 * @returns 追加的三角形数量。
 */
export function appendLineStroke(
  output: number[],
  geometry: readonly VectorPoint[],
  width: number,
  color: StrokeColor,
): number {
  if (!isValidWidth(width)) return 0
  const points = sanitizePoints(geometry)
  if (points.length < 2) return 0
  const halfWidth = width / 2
  let triangles = 0
  for (let index = 1; index < points.length; index += 1) {
    triangles += appendSegment(
      output,
      points[index - 1],
      points[index],
      halfWidth,
      color,
    )
    if (index < points.length - 1) {
      triangles += appendJoin(output, points[index], halfWidth, color)
    }
  }
  return triangles
}

function appendSegment(
  output: number[],
  start: VectorPoint,
  end: VectorPoint,
  halfWidth: number,
  color: StrokeColor,
): number {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const length = Math.hypot(dx, dy)
  if (length < 1e-9) return 0
  const nx = -dy / length
  const ny = dx / length
  appendVertex(output, start, color, nx, ny, halfWidth)
  appendVertex(output, start, color, -nx, -ny, halfWidth)
  appendVertex(output, end, color, nx, ny, halfWidth)
  appendVertex(output, start, color, -nx, -ny, halfWidth)
  appendVertex(output, end, color, -nx, -ny, halfWidth)
  appendVertex(output, end, color, nx, ny, halfWidth)
  return 2
}

function appendJoin(
  output: number[],
  point: VectorPoint,
  halfWidth: number,
  color: StrokeColor,
): number {
  for (let index = 0; index < JOIN_SEGMENTS; index += 1) {
    const angle0 = index / JOIN_SEGMENTS * FULL_CIRCLE
    const angle1 = (index + 1) / JOIN_SEGMENTS * FULL_CIRCLE
    appendVertex(output, point, color, 0, 0, 0)
    appendVertex(
      output,
      point,
      color,
      Math.cos(angle0),
      Math.sin(angle0),
      halfWidth,
    )
    appendVertex(
      output,
      point,
      color,
      Math.cos(angle1),
      Math.sin(angle1),
      halfWidth,
    )
  }
  return JOIN_SEGMENTS
}

function appendVertex(
  output: number[],
  point: VectorPoint,
  color: StrokeColor,
  normalX: number,
  normalY: number,
  halfWidth: number,
): void {
  output.push(
    point[0],
    point[1],
    color[0],
    color[1],
    color[2],
    color[3],
    normalX,
    normalY,
    halfWidth,
  )
}

function sanitizePoints(
  geometry: readonly VectorPoint[],
): VectorPoint[] {
  const points: VectorPoint[] = []
  for (const point of geometry) {
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue
    const previous = points[points.length - 1]
    if (previous && previous[0] === point[0] && previous[1] === point[1]) {
      continue
    }
    points.push(point)
  }
  return points
}

function isValidWidth(width: number): boolean {
  return Number.isFinite(width) && width > 0
}
