/** 构建阶段把 OSM 关系切成与底图同一 XYZ 网格的主题图层。 */
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

import { VectorTile } from '@mapbox/vector-tile'
import geojsonvt from 'geojson-vt'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

const EXTENT = 4096
const BUFFER = 64
const MODES = new Map([
  ['hiking_routes', new Set(['hiking', 'foot', 'walking'])],
  ['cycling_routes', new Set(['bicycle', 'mtb'])],
  ['transit', new Set(['subway', 'tram', 'light_rail', 'train', 'monorail', 'funicular'])],
])
const NATIONAL = new Set(['iwn', 'nwn', 'icn', 'ncn'])
const REGIONAL = new Set(['rwn', 'rcn'])
const MIN_ZOOM = { railway: 9, national: 10, regional: 12, local: 13, station: 12 }

function earliest(props, point) {
  if (point) return MIN_ZOOM.station
  if (props.layer === 'transit') return MIN_ZOOM.railway
  if (NATIONAL.has(props.network)) return MIN_ZOOM.national
  if (REGIONAL.has(props.network)) return MIN_ZOOM.regional
  return MIN_ZOOM.local
}

function position(xy) {
  return Array.isArray(xy) && xy.length === 2 && xy.every(Number.isFinite)
    && Math.abs(xy[0]) <= 180 && Math.abs(xy[1]) <= 90
}

function validate(feature, number) {
  const props = feature?.properties
  if (!MODES.get(props?.layer)?.has(props.route)) throw new Error('路线图层无效，行 ' + number)
  const geometry = feature.geometry
  const point = geometry?.type === 'Point'
  const coordinates = geometry?.coordinates
  const valid = point ? position(coordinates)
    : geometry?.type === 'LineString' && Array.isArray(coordinates)
      && coordinates.length >= 2 && coordinates.every(position)
  if (feature.type !== 'Feature' || !valid || !Number.isSafeInteger(props.route_id)) {
    throw new Error('路线几何或关系编号无效，行 ' + number)
  }
  for (const [key, value] of Object.entries(props)) {
    if (!['string', 'number', 'boolean'].includes(typeof value) || key in Object.prototype) {
      throw new Error('路线属性无效，行 ' + number)
    }
  }
  return { type: 'Feature', geometry, properties: { ...props, min: earliest(props, point) } }
}

async function readRoutes(path, maxZoom) {
  const features = []
  const stream = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let number = 0
  try {
    for await (const line of lines) {
      number += 1
      if (!line.trim()) continue
      features.push(validate(JSON.parse(line), number))
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  if (!features.length) throw new Error('路线文件为空')
  return geojsonvt({ type: 'FeatureCollection', features }, {
    maxZoom, indexMaxZoom: Math.min(maxZoom, 5), extent: EXTENT, buffer: BUFFER,
  })
}

function collected(tile, zoom, maxZoom) {
  const layers = Object.create(null)
  for (const feature of tile?.features ?? []) {
    const { layer, min, ...tags } = feature.tags
    if (zoom < min && zoom < maxZoom) continue
    const target = layers[layer] ??= { features: [] }
    const id = tags.osm_way ?? tags.osm_node ?? tags.route_id
    target.features.push({ id, geometry: feature.geometry, type: feature.type, tags })
  }
  return layers
}

/** MVT 根消息的图层是 repeated 字段，直接追加能保留原始底图的字节和属性精度。 */
export async function routeTiles(path, manifest) {
  const index = await readRoutes(path, manifest.max_zoom)
  const included = new Set()
  const minimums = {}
  return {
    append(data, { z, x, y }) {
      const layers = collected(index.getTile(z, x, y), z, manifest.max_zoom)
      const names = Object.keys(layers)
      if (!names.length) return data
      const previous = new VectorTile(new PbfReader(data)).layers
      for (const layer of names) {
        if (Object.hasOwn(previous, layer)) throw new Error('源包已有同名路线图层 ' + layer)
        included.add(layer)
        minimums[layer] = Math.min(minimums[layer] ?? z, z)
      }
      return Buffer.concat([data, vtpbf.fromGeojsonVt(layers, { extent: EXTENT, version: 2 })])
    },
    layers() {
      return [...MODES.keys()].filter(name => included.has(name))
    },
    minimums: () => ({ ...minimums }),
  }
}
