/**
 * 本地标注几何的框选范围计算。
 *
 * 只处理经纬度 GeoJSON 几何，不依赖 DOM、地图 provider 或渲染后端。
 */

export type GeoBounds = readonly [
  west: number,
  south: number,
  east: number,
  north: number,
]

type Position = readonly number[]

export interface GeometryLike {
  type: string
  coordinates?: unknown
}

/** 平移几何副本；用于本地标注拖动，不修改原对象。 */
export function translateGeometry(
  geometry: GeometryLike,
  deltaLon: number,
  deltaLat: number,
): GeometryLike {
  return {
    ...geometry,
    coordinates: shiftCoordinates(
      geometry.coordinates,
      deltaLon,
      deltaLat,
    ),
  }
}

/** 按嵌套坐标路径替换一个顶点；返回副本，越界路径返回原几何。 */
export function replaceGeometryCoordinate(
  geometry: GeometryLike,
  path: readonly number[],
  coordinate: readonly [number, number],
): GeometryLike {
  if (path.length === 0) return geometry
  const copy = JSON.parse(JSON.stringify(geometry)) as GeometryLike
  let cursor: unknown = copy.coordinates
  for (const index of path.slice(0, -1)) {
    if (!Array.isArray(cursor) || !Array.isArray(cursor[index])) {
      return geometry
    }
    cursor = cursor[index]
  }
  const last = path[path.length - 1]
  if (!Array.isArray(cursor) || !Array.isArray(cursor[last])) {
    return geometry
  }
  cursor[last] = [coordinate[0], coordinate[1]]
  return copy
}

/** 返回几何经纬度包围盒；非法/空几何返回 null。 */
export function geometryBounds(
  geometry: GeometryLike,
): [number, number, number, number] | null {
  const points = collectPoints(geometry).filter(isPosition)
  if (points.length === 0) return null
  let west = Infinity
  let south = Infinity
  let east = -Infinity
  let north = -Infinity
  for (const point of points) {
    west = Math.min(west, point[0])
    south = Math.min(south, point[1])
    east = Math.max(east, point[0])
    north = Math.max(north, point[1])
  }
  return [west, south, east, north]
}

/** 判断点、线、面是否与框选范围相交（含边界与内部包含）。 */
export function geometryIntersectsBounds(
  geometry: GeometryLike,
  bounds: GeoBounds,
): boolean {
  const box = normalizeBounds(bounds)
  if (!box) return false
  switch (geometry.type) {
    case 'Point':
      return isPosition(geometry.coordinates)
        && pointInBounds(geometry.coordinates, box)
    case 'MultiPoint':
      return positions(geometry.coordinates).some((point) =>
        pointInBounds(point, box)
      )
    case 'LineString':
      return lineIntersects(
        positions(geometry.coordinates),
        box,
      )
    case 'MultiLineString':
      return lines(geometry.coordinates).some((line) =>
        lineIntersects(line, box)
      )
    case 'Polygon':
      return polygonIntersects(rings(geometry.coordinates), box)
    case 'MultiPolygon':
      return polygons(geometry.coordinates).some((polygon) =>
        polygonIntersects(polygon, box)
      )
    default:
      return false
  }
}

function collectPoints(geometry: GeometryLike): unknown[] {
  if (geometry.type === 'Point') return [geometry.coordinates]
  if (geometry.type === 'LineString' || geometry.type === 'MultiPoint') {
    return positions(geometry.coordinates)
  }
  if (geometry.type === 'Polygon' || geometry.type === 'MultiLineString') {
    return rings(geometry.coordinates).flat()
  }
  if (geometry.type === 'MultiPolygon') {
    return polygons(geometry.coordinates).flat(2)
  }
  return []
}

function lineIntersects(
  points: Position[],
  box: readonly [number, number, number, number],
): boolean {
  if (points.length === 0) return false
  if (points.some((point) => pointInBounds(point, box))) return true
  for (let index = 1; index < points.length; index += 1) {
    if (segmentIntersectsBox(points[index - 1], points[index], box)) {
      return true
    }
  }
  return false
}

function polygonIntersects(
  polygon: Position[][],
  box: readonly [number, number, number, number],
): boolean {
  const outer = polygon[0] ?? []
  if (outer.some((point) => pointInBounds(point, box))) return true
  if (polygon.some((ring) => ring.some((point, index) =>
    index > 0 && segmentIntersectsBox(ring[index - 1], point, box)
  ))) {
    return true
  }
  const center: Position = [
    (box[0] + box[2]) / 2,
    (box[1] + box[3]) / 2,
  ]
  return pointInRing(center, outer)
    && !polygon.slice(1).some((hole) => pointInRing(center, hole))
}

function segmentIntersectsBox(
  start: Position,
  end: Position,
  box: readonly [number, number, number, number],
): boolean {
  if (pointInBounds(start, box) || pointInBounds(end, box)) return true
  const west = box[0]
  const south = box[1]
  const east = box[2]
  const north = box[3]
  return [
    [[west, south], [east, south]],
    [[east, south], [east, north]],
    [[east, north], [west, north]],
    [[west, north], [west, south]],
  ].some(([left, right]) => segmentsIntersect(
    start,
    end,
    left,
    right,
  ))
}

function segmentsIntersect(
  a: Position,
  b: Position,
  c: Position,
  d: Position,
): boolean {
  const orientation = (
    p: Position,
    q: Position,
    r: Position,
  ) => Math.sign(
    (q[0] - p[0]) * (r[1] - p[1])
    - (q[1] - p[1]) * (r[0] - p[0]),
  )
  const abC = orientation(a, b, c)
  const abD = orientation(a, b, d)
  const cdA = orientation(c, d, a)
  const cdB = orientation(c, d, b)
  if (abC !== abD && cdA !== cdB) return true
  return (
    (abC === 0 && onSegment(a, c, b))
    || (abD === 0 && onSegment(a, d, b))
    || (cdA === 0 && onSegment(c, a, d))
    || (cdB === 0 && onSegment(c, b, d))
  )
}

function onSegment(start: Position, point: Position, end: Position): boolean {
  return point[0] >= Math.min(start[0], end[0])
    && point[0] <= Math.max(start[0], end[0])
    && point[1] >= Math.min(start[1], end[1])
    && point[1] <= Math.max(start[1], end[1])
}

function pointInRing(point: Position, ring: Position[]): boolean {
  let inside = false
  for (let index = 0, previous = ring.length - 1;
    index < ring.length; previous = index, index += 1) {
    const current = ring[index]
    const prior = ring[previous]
    const crosses = (current[1] > point[1]) !== (prior[1] > point[1])
      && point[0] < (
        (prior[0] - current[0]) * (point[1] - current[1])
        / (prior[1] - current[1] || Number.EPSILON)
        + current[0]
      )
    if (crosses) inside = !inside
  }
  return inside
}

function pointInBounds(
  point: Position,
  box: readonly [number, number, number, number],
): boolean {
  return point[0] >= box[0] && point[0] <= box[2]
    && point[1] >= box[1] && point[1] <= box[3]
}

function normalizeBounds(
  bounds: GeoBounds,
): [number, number, number, number] | null {
  if (bounds.length !== 4 || bounds.some((value) => !Number.isFinite(value))) {
    return null
  }
  return [
    Math.min(bounds[0], bounds[2]),
    Math.min(bounds[1], bounds[3]),
    Math.max(bounds[0], bounds[2]),
    Math.max(bounds[1], bounds[3]),
  ]
}

function positions(value: unknown): Position[] {
  return Array.isArray(value) ? value.filter(isPosition) : []
}

function shiftCoordinates(
  value: unknown,
  deltaLon: number,
  deltaLat: number,
): unknown {
  if (!Array.isArray(value)) return value
  if (value.length >= 2 && value.every((item) => typeof item === 'number')) {
    return [value[0] + deltaLon, value[1] + deltaLat]
  }
  return value.map((item) => shiftCoordinates(item, deltaLon, deltaLat))
}

function rings(value: unknown): Position[][] {
  return Array.isArray(value)
    ? value.map(positions).filter((ring) => ring.length > 0)
    : []
}

function lines(value: unknown): Position[][] {
  return rings(value)
}

function polygons(value: unknown): Position[][][] {
  return Array.isArray(value)
    ? value.map(rings).filter((polygon) => polygon.length > 0)
    : []
}

function isPosition(value: unknown): value is Position {
  return Array.isArray(value)
    && value.length >= 2
    && Number.isFinite(Number(value[0]))
    && Number.isFinite(Number(value[1]))
}
