/**
 * MVT/PBF 矢量瓦片解码。
 *
 * 只做数据归一化，不包含渲染和样式逻辑；渲染器消费稳定的
 * VectorTileLayer 数据模型。
 */

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'

export type VectorFeatureType = 'point' | 'line' | 'polygon'
export type VectorPoint = readonly [x: number, y: number]

export interface VectorFeature {
  id?: number
  type: VectorFeatureType
  properties: Record<string, string | number | boolean>
  geometry: VectorPoint[][]
}

export interface VectorTileLayer {
  name: string
  extent: number
  features: VectorFeature[]
}

/**
 * 解码一个未压缩的 MVT tile。
 *
 * 浏览器 fetch 通常会自动解压 gzip/brotli；如果服务端显式返回压缩体，
 * 调用方应先解压再交给本函数。解析失败统一抛出可展示的错误。
 */
export function decodeVectorTile(
  data: ArrayBuffer | Uint8Array,
): VectorTileLayer[] {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.byteLength === 0) {
    throw new Error('矢量瓦片为空')
  }
  try {
    const tile = new VectorTile(new PbfReader(bytes))
    return Object.values(tile.layers).map((layer) => ({
      name: layer.name,
      extent: layer.extent,
      features: Array.from(
        { length: layer.length },
        (_, index) => normalizeFeature(layer.feature(index)),
      ),
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`矢量瓦片解析失败：${message}`)
  }
}

function normalizeFeature(feature: {
  id?: number
  type: number
  properties: Record<string, string | number | boolean>
  loadGeometry: () => Array<Array<{ x: number; y: number }>>
}): VectorFeature {
  const type = featureType(feature.type)
  const geometry = feature.loadGeometry().map((ring) =>
    ring.map((point) => [point.x, point.y] as const),
  )
  return {
    ...(feature.id === undefined ? {} : { id: feature.id }),
    type,
    properties: { ...feature.properties },
    geometry,
  }
}

function featureType(type: number): VectorFeatureType {
  if (type === 1) return 'point'
  if (type === 2) return 'line'
  if (type === 3) return 'polygon'
  throw new Error(`不支持的矢量要素类型：${type}`)
}
