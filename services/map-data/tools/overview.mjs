/** 可选的 SDK 概览瓦片构建。仅在构建机加载 SDK 可见性规则，不进入服务镜像。 */
import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

import { shouldRenderBaseGeometry } from '../../../packages/map-sdk/src/style/feature-visibility.ts'
import { buildEmptyTile } from '../fixture.mjs'

const DISPLAY_FILTERS = new Set(['transportation', 'boundary', 'landuse', 'landcover', 'building'])
const TARGET_EXTENT = 512
const TOLERANCE_FRACTION = 1 / 1024

/** 使用不超过四分之一逻辑像素的容差简化线段。保留首尾点，闭环不参与。 */
export function simplifyLine(points, tolerance) {
  const end = points.length - 1
  if (end <= 1 || equal(points[0], points[end])) return points
  const keep = new Uint8Array(points.length)
  keep[0] = keep[end] = 1
  const pending = [[0, end]]
  while (pending.length > 0) {
    const [first, last] = pending.pop()
    const split = farthestPoint(points, first, last, tolerance * tolerance)
    if (split === -1) continue
    keep[split] = 1
    pending.push([first, split], [split, last])
  }
  return points.filter((_, index) => keep[index])
}

function farthestPoint(points, first, last, threshold) {
  const a = points[first], b = points[last]
  const dx = b.x - a.x, dy = b.y - a.y
  const length = dx * dx + dy * dy
  let split = -1
  for (let i = first + 1; i < last; i += 1) {
    const px = points[i].x - a.x, py = points[i].y - a.y
    const t = length ? Math.min(1, Math.max(0, (px * dx + py * dy) / length)) : 0
    const distance = (px - t * dx) ** 2 + (py - t * dy) ** 2
    if (distance <= threshold) continue
    threshold = distance
    split = i
  }
  return split
}

function equal(a, b) {
  return a.x === b.x && a.y === b.y
}

function signedArea(points) {
  let area = 0
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1], b = points[i]
    area += a.x * b.y - a.y * b.x
  }
  return area / 2
}

function quantize(points, type, scale) {
  const result = []
  for (const point of points) {
    const copy = { x: Math.round(point.x / scale), y: Math.round(point.y / scale) }
    if (!result.length || !equal(copy, result.at(-1))) result.push(copy)
  }
  if (type === 2 && result.length < 2) return null
  if (type === 3) {
    const ratio = signedArea(result) * scale * scale / signedArea(points)
    if (result.length < 4 || !Number.isFinite(ratio) || ratio < 0.5 || ratio > 2) return null
  }
  return result
}

function layerRows(layer, zoom) {
  const rows = []
  for (let index = 0; index < layer.length; index += 1) {
    const feature = layer.feature(index)
    if (DISPLAY_FILTERS.has(layer.name) && !shouldRenderBaseGeometry(layer.name, feature, zoom)) continue
    const parts = feature.loadGeometry()
    const geometry = feature.type === 2
      ? parts.map(line => simplifyLine(line, layer.extent * TOLERANCE_FRACTION))
      : parts
    rows.push({ id: feature.id, properties: feature.properties, type: feature.type, geometry })
  }
  return rows
}

// 任一子环退化或方向改变时，整层提高精度。点保留原坐标以稳定标注与拾取。
function rescale(rows, scale) {
  if (scale === 1) return rows
  const converted = []
  for (const row of rows) {
    if (row.type === 1) return null
    const geometry = row.geometry.map(part => quantize(part, row.type, scale))
    if (geometry.includes(null)) return null
    converted.push({ ...row, geometry })
  }
  return converted
}

function compactLayer(layer, zoom) {
  const rows = layerRows(layer, zoom)
  if (!rows.length) return null
  let scale = 1
  while (layer.extent % (scale * 2) === 0 && layer.extent / scale >= TARGET_EXTENT * 2) scale *= 2
  if (rows.some(row => row.type === 1)) scale = 1
  let values = rescale(rows, scale)
  while (!values) {
    scale /= 2
    values = rescale(rows, scale)
  }
  return {
    name: layer.name, version: layer.version, extent: layer.extent / scale, length: values.length,
    feature: index => ({ ...values[index], loadGeometry: () => values[index].geometry }),
  }
}

/** 最高源层级由上层原样复制。空概览仍编码为合法 MVT。 */
export function compactOverview(buffer, zoom) {
  const input = new VectorTile(new PbfReader(buffer))
  const layers = Object.create(null)
  for (const layer of Object.values(input.layers)) {
    const compact = compactLayer(layer, zoom)
    if (compact) layers[layer.name] = compact
  }
  return Object.keys(layers).length ? Buffer.from(vtpbf({ layers })) : buildEmptyTile()
}
