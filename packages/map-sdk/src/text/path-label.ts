/** 道路标签的屏幕空间折线测量、采样与逐字锚点计算。 */

export interface PathLabelPoint {
  readonly x: number
  readonly y: number
}

export interface PathLabelAnchor extends PathLabelPoint {
  readonly angle: number
  readonly distance: number
}

export interface PathLabelBounds {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

const MIN_SEGMENT_LENGTH = 1e-6
const COMPLEX_SCRIPTS = [
  'Arabic', 'Hebrew', 'Syriac', 'Thaana', 'Nko', 'Samaritan',
  'Mandaic', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati',
  'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala',
  'Thai', 'Lao', 'Tibetan', 'Myanmar', 'Khmer', 'Mongolian',
] as const
const COMPLEX_TEXT = new RegExp(
  `[\\p{M}${COMPLEX_SCRIPTS
    .map((script) => `\\p{Script=${script}}`)
    .join('')}]`,
  'u',
)

/** 仅对不依赖上下文 shaping 的文字启用逐字曲线排布。 */
export function canLayOutGlyphsAlongPath(text: string): boolean {
  return !COMPLEX_TEXT.test(text)
}

/** 将主要向左延伸的路径反转为屏幕上的可读文字方向。 */
export function orientPathForReading(
  points: readonly PathLabelPoint[],
): PathLabelPoint[] {
  const clean = points
    .filter((point) =>
      Number.isFinite(point.x) && Number.isFinite(point.y))
    .map((point) => ({ x: point.x, y: point.y }))
  let horizontal = 0
  for (let index = 1; index < clean.length; index += 1) {
    horizontal += clean[index].x - clean[index - 1].x
  }
  return horizontal < -MIN_SEGMENT_LENGTH ? clean.reverse() : clean
}

export function labelPathLength(
  points: readonly PathLabelPoint[],
): number {
  return pathSegments(points).reduce((total, segment) =>
    total + segment.length, 0)
}

/** 按距离采样路径；距离超出范围时夹到首尾端点。 */
export function sampleLabelPath(
  points: readonly PathLabelPoint[],
  distance: number,
): PathLabelAnchor | null {
  const segments = pathSegments(points)
  if (segments.length === 0) return null
  const total = segments.reduce((sum, segment) => sum + segment.length, 0)
  const target = Math.max(0, Math.min(total, finiteOrZero(distance)))
  let traversed = 0
  for (const segment of segments) {
    if (target <= traversed + segment.length
      || segment === segments[segments.length - 1]) {
      const ratio = segment.length <= MIN_SEGMENT_LENGTH
        ? 0
        : Math.max(0, Math.min(1, (target - traversed) / segment.length))
      return {
        x: segment.start.x + (segment.end.x - segment.start.x) * ratio,
        y: segment.start.y + (segment.end.y - segment.start.y) * ratio,
        angle: readableAngle(
          segment.end.x - segment.start.x,
          segment.end.y - segment.start.y,
        ),
        distance: target,
      }
    }
    traversed += segment.length
  }
  return null
}

/** 返回居中标签宽度所覆盖路径条的轴对齐包围盒。 */
export function labelPathBounds(
  points: readonly PathLabelPoint[],
  labelWidth: number,
  height: number,
): PathLabelBounds | null {
  if (!Number.isFinite(labelWidth) || labelWidth <= 0
    || !Number.isFinite(height) || height <= 0) return null
  const total = labelPathLength(points)
  if (total <= 0 || labelWidth > total + MIN_SEGMENT_LENGTH) return null
  const start = (total - labelWidth) / 2
  const sliced = slicePath(points, start, start + labelWidth)
  if (sliced.length < 2) return null
  const halfHeight = height / 2
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (let index = 1; index < sliced.length; index += 1) {
    const startPoint = sliced[index - 1]
    const endPoint = sliced[index]
    const dx = endPoint.x - startPoint.x
    const dy = endPoint.y - startPoint.y
    const length = Math.hypot(dx, dy)
    if (length <= MIN_SEGMENT_LENGTH) continue
    const normalX = -dy / length * halfHeight
    const normalY = dx / length * halfHeight
    for (const point of [startPoint, endPoint]) {
      left = Math.min(left, point.x - Math.abs(normalX))
      top = Math.min(top, point.y - Math.abs(normalY))
      right = Math.max(right, point.x + Math.abs(normalX))
      bottom = Math.max(bottom, point.y + Math.abs(normalY))
    }
  }
  if (!Number.isFinite(left)) return null
  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  }
}

/**
 * 将标签内 glyph 的 CSS 中心偏移映射到居中路径的切线锚点。
 */
export function glyphsAlongLabelPath(
  points: readonly PathLabelPoint[],
  centers: readonly number[],
  labelWidth: number,
): PathLabelAnchor[] {
  const total = labelPathLength(points)
  if (total <= 0 || labelWidth <= 0 || labelWidth > total + MIN_SEGMENT_LENGTH) {
    return []
  }
  const start = (total - labelWidth) / 2
  const anchors: PathLabelAnchor[] = []
  for (const center of centers) {
    if (!Number.isFinite(center)) return []
    const anchor = sampleLabelPath(points, start + center)
    if (!anchor) return []
    anchors.push(anchor)
  }
  return anchors
}

interface PathSegment {
  readonly start: PathLabelPoint
  readonly end: PathLabelPoint
  readonly length: number
}

function pathSegments(
  points: readonly PathLabelPoint[],
): PathSegment[] {
  const clean = points.filter((point) =>
    Number.isFinite(point.x) && Number.isFinite(point.y))
  const segments: PathSegment[] = []
  for (let index = 1; index < clean.length; index += 1) {
    const start = clean[index - 1]
    const end = clean[index]
    const length = Math.hypot(end.x - start.x, end.y - start.y)
    if (length > MIN_SEGMENT_LENGTH) segments.push({ start, end, length })
  }
  return segments
}

function slicePath(
  points: readonly PathLabelPoint[],
  startDistance: number,
  endDistance: number,
): PathLabelPoint[] {
  const segments = pathSegments(points)
  const output: PathLabelPoint[] = []
  let traversed = 0
  for (const segment of segments) {
    const segmentStart = traversed
    const segmentEnd = traversed + segment.length
    const overlapStart = Math.max(startDistance, segmentStart)
    const overlapEnd = Math.min(endDistance, segmentEnd)
    if (overlapEnd >= overlapStart) {
      const startPoint = pointAtSegmentDistance(
        segment,
        overlapStart - segmentStart,
      )
      const endPoint = pointAtSegmentDistance(
        segment,
        overlapEnd - segmentStart,
      )
      appendPoint(output, startPoint)
      appendPoint(output, endPoint)
    }
    traversed = segmentEnd
    if (traversed >= endDistance) break
  }
  return output
}

function pointAtSegmentDistance(
  segment: PathSegment,
  distance: number,
): PathLabelPoint {
  const ratio = Math.max(0, Math.min(1, distance / segment.length))
  return {
    x: segment.start.x + (segment.end.x - segment.start.x) * ratio,
    y: segment.start.y + (segment.end.y - segment.start.y) * ratio,
  }
}

function appendPoint(
  points: PathLabelPoint[],
  next: PathLabelPoint,
): void {
  const previous = points[points.length - 1]
  if (previous && Math.hypot(previous.x - next.x, previous.y - next.y)
    <= MIN_SEGMENT_LENGTH) return
  points.push(next)
}

function readableAngle(dx: number, dy: number): number {
  let angle = Math.atan2(dy, dx) * 180 / Math.PI
  if (angle > 90) angle -= 180
  if (angle < -90) angle += 180
  return angle
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0
}
