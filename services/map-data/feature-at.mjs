/**
 * 本地矢量要素详情：在 map-data 内解码已安装 MVT，按经纬度命中点/线/面。
 * 这里不请求任何在线检索或地点详情服务。
 */

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'

const MAX_ZOOM = 22
const TILE_EXTENT = 4096
const MAX_TOLERANCE = 64
const MAX_PROPERTIES = 50
const MAX_PROPERTY_LENGTH = 500

export class FeatureAtError extends Error {}

/** 将 WGS84 经纬度转换为指定 zoom 下的瓦片索引。 */
export function lonLatToTile(lon, lat, z) {
  if (!Number.isInteger(z) || z < 0 || z > MAX_ZOOM) {
    throw new FeatureAtError('feature zoom 不合法')
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180
    || !Number.isFinite(lat) || lat < -85.05112878 || lat > 85.05112878) {
    throw new FeatureAtError('feature 经纬度不合法')
  }
  const count = 2 ** z
  const radians = lat * (Math.PI / 180)
  const worldX = lon === 180 ? 0 : (lon + 180) / 360
  const worldY = (1 - Math.log(
    Math.tan(Math.PI / 4 + radians / 2),
  ) / Math.PI) / 2
  return {
    z,
    x: Math.max(0, Math.min(count - 1, Math.floor(worldX * count))),
    y: Math.max(0, Math.min(count - 1, Math.floor(worldY * count))),
  }
}

/** Resolve the owner with the same Mercator-area, detail and ID order as the SDK. */
export function featureSource(packages, lon, lat, zoom) {
  const longitude = lon === 180 ? -180 : lon
  const owners = packages.filter(({ bbox: [west, south, east, north], min_zoom }) =>
    zoom >= min_zoom && west <= longitude && longitude < east && south < lat && lat <= north)
  return owners.sort(comparePackageCoverage)[0]
}

/** 让重叠位置的要素与检索结果共用同一个优先级。 */
export function comparePackageCoverage(a, b) {
  const heightAt = latitude => Math.asinh(Math.tan(Math.max(-85.05112878,
    Math.min(85.05112878, latitude)) * Math.PI / 180))
  const area = ({ bbox: [w, s, e, n] }) => (e - w) * (heightAt(n) - heightAt(s))
  return area(a) - area(b) || b.max_zoom - a.max_zoom
    || a.region_code.localeCompare(b.region_code)
}

/** 在已定位瓦片中查找最上层本地要素；没有命中时返回 null。 */
export function findFeatureAt(data, tile, lon, lat, tolerance = 8) {
  if (!data || data.byteLength === 0) return null
  const target = Number.isFinite(tolerance)
    ? Math.max(0, Math.min(MAX_TOLERANCE, tolerance))
    : 8
  const vectorTile = new VectorTile(new PbfReader(new Uint8Array(data)))
  const hits = []
  for (const [layerName, layer] of Object.entries(vectorTile.layers)) {
    const extent = layer.extent || TILE_EXTENT
    const point = tilePoint(lon, lat, tile, extent)
    const scaledTolerance = target * extent / TILE_EXTENT
    for (let index = 0; index < layer.length; index += 1) {
      const feature = layer.feature(index)
      const geometry = feature.loadGeometry()
      if (!hitFeature(feature.type, geometry, point, scaledTolerance)) continue
      hits.push({
        layer: layerName,
        index,
        feature,
        priority: featurePriority(layerName, feature.type),
      })
    }
  }
  hits.sort((left, right) => left.priority - right.priority)
  const hit = hits[0]
  if (!hit) return null
  return {
    id: String(hit.feature.id ?? `${hit.layer}:${hit.index}`),
    layer: hit.layer,
    geometry_type: ['Point', 'LineString', 'Polygon'][hit.feature.type - 1],
    properties: safeProperties(hit.feature.properties),
    tile,
  }
}

function tilePoint(lon, lat, tile, extent) {
  const count = 2 ** tile.z
  const radians = lat * (Math.PI / 180)
  const worldX = lon === 180 ? 0 : (lon + 180) / 360
  const worldY = (1 - Math.log(
    Math.tan(Math.PI / 4 + radians / 2),
  ) / Math.PI) / 2
  return {
    x: (worldX * count - tile.x) * extent,
    y: (worldY * count - tile.y) * extent,
  }
}

function hitFeature(type, geometry, point, tolerance) {
  if (type === 1) {
    return geometry.some((part) =>
      part.some((item) => distance(point, item) <= tolerance))
  }
  if (type === 2) {
    return geometry.some((part) => lineHit(part, point, tolerance))
  }
  if (type === 3) {
    if (pointInRings(geometry, point)) return true
    return geometry.some((part) => lineHit(part, point, tolerance))
  }
  return false
}

function lineHit(points, point, tolerance) {
  if (points.length === 1) return distance(point, points[0]) <= tolerance
  for (let index = 1; index < points.length; index += 1) {
    if (segmentDistance(point, points[index - 1], points[index]) <= tolerance) {
      return true
    }
  }
  return false
}

function pointInRings(rings, point) {
  let inside = false
  for (const ring of rings) {
    if (pointInRing(ring, point)) inside = !inside
  }
  return inside
}

function pointInRing(ring, point) {
  let inside = false
  for (let index = 0, previous = ring.length - 1;
    index < ring.length; previous = index, index += 1) {
    const currentPoint = ring[index]
    const previousPoint = ring[previous]
    const intersects = (currentPoint.y > point.y)
      !== (previousPoint.y > point.y)
      && point.x < (previousPoint.x - currentPoint.x)
        * (point.y - currentPoint.y)
        / ((previousPoint.y - currentPoint.y) || Number.EPSILON)
        + currentPoint.x
    if (intersects) inside = !inside
  }
  return inside
}

function segmentDistance(point, start, end) {
  const dx = end.x - start.x
  const dy = end.y - start.y
  if (dx === 0 && dy === 0) return distance(point, start)
  const t = Math.max(0, Math.min(1,
    ((point.x - start.x) * dx + (point.y - start.y) * dy)
      / (dx * dx + dy * dy)))
  return distance(point, {
    x: start.x + t * dx,
    y: start.y + t * dy,
  })
}

function distance(left, right) {
  return Math.hypot(left.x - right.x, left.y - right.y)
}

function featurePriority(layerName, type) {
  const layerBias = layerName === 'place'
    ? -3
    : layerName === 'poi'
      ? -2
      : 0
  return layerBias + (type === 1 ? 0 : type === 2 ? 10 : 20)
}

function safeProperties(properties) {
  const output = {}
  for (const [key, value] of Object.entries(properties || {}).slice(
    0,
    MAX_PROPERTIES,
  )) {
    if (!/^[A-Za-z0-9_:.-]{1,80}$/.test(key)) continue
    if (typeof value === 'string') {
      output[key] = value.slice(0, MAX_PROPERTY_LENGTH)
    } else if (
      typeof value === 'number'
      || typeof value === 'boolean'
      || value === null
    ) {
      output[key] = value
    }
  }
  return output
}
