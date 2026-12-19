import {
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'

import { withinBbox } from '../search-order.mjs'
import { SEARCH_FORMAT } from '../search-db.mjs'
import { mergeAddressRecords } from './search-addresses.mjs'
import { writeSearchDatabase } from './search-index-db.mjs'

const MAX_JSON_MIRROR_PLACES = 20_000

const SEARCH_LAYERS = new Set([
  'place',
  'poi',
  'park',
  'mountain_peak',
  'water_name',
  'transportation_name',
])

const NAME_KEYS = [
  'name:zh',
  'name:zh-Hans',
  'name:zh-Hant',
  'name',
  'name:en',
  'name:latin',
  'name_int',
]

const ALIAS_KEYS = [
  'name:en',
  'name:latin',
  'name_int',
  'name:fr',
  'name:it',
  'name:de',
  'name:es',
  'name:ru',
  'name:ja',
  'name:ko',
  'name:zh-Hant',
]

const CATEGORY_BY_CLASS = new Map(Object.entries({
  restaurant: 'eat',
  fast_food: 'eat',
  cafe: 'eat',
  bar: 'nightlife',
  pub: 'nightlife',
  beer: 'nightlife',
  ice_cream: 'food',
  bakery: 'food',
  grocery: 'food',
  supermarket: 'food',
  convenience: 'food',
  butcher: 'food',
  alcohol_shop: 'food',
  marketplace: 'food',
  lodging: 'hotel',
  hotel: 'hotel',
  motel: 'hotel',
  hostel: 'hotel',
  guest_house: 'hotel',
  attraction: 'tourism',
  museum: 'tourism',
  art_gallery: 'tourism',
  information: 'tourism',
  monument: 'tourism',
  zoo: 'tourism',
  theme_park: 'tourism',
  viewpoint: 'tourism',
  bus: 'transport',
  railway: 'transport',
  tram: 'transport',
  subway: 'transport',
  ferry: 'transport',
  harbor: 'transport',
  taxi: 'transport',
  bicycle_rental: 'transport',
  car_rental: 'transport',
  fuel: 'fuel',
  charging_station: 'fuel',
  parking: 'parking',
  motorcycle_parking: 'parking',
  bicycle_parking: 'parking',
  shop: 'shopping',
  clothing_store: 'shopping',
  mall: 'shopping',
  department_store: 'shopping',
  books: 'shopping',
  electronics: 'shopping',
  florist: 'shopping',
  gift: 'shopping',
  jewelry: 'shopping',
  shoes: 'shopping',
  sports: 'shopping',
  second_hand: 'secondhand',
  charity: 'secondhand',
  antique: 'secondhand',
  atm: 'atm',
  bank: 'bank',
  nightclub: 'nightlife',
  casino: 'nightlife',
  cinema: 'entertainment',
  theatre: 'entertainment',
  sports_centre: 'entertainment',
  stadium: 'entertainment',
  pitch: 'entertainment',
  swimming_pool: 'entertainment',
  athletics: 'entertainment',
  basketball: 'entertainment',
  playground: 'children',
  kindergarten: 'children',
  childcare: 'children',
  school: 'children',
  college: 'children',
  drinking_water: 'water',
  fountain: 'water',
  hospital: 'hospital',
  clinic: 'hospital',
  doctors: 'hospital',
  dentist: 'hospital',
  pharmacy: 'pharmacy',
  recycling: 'recycling',
  caravan: 'rv',
  campsite: 'rv',
  police: 'police',
  toilets: 'toilet',
  post: 'post',
  post_office: 'post',
}))

const args = parseArgs(process.argv.slice(2))
const packageDir = args.package
const manifest = JSON.parse(
  readFileSync(join(packageDir, 'manifest.json'), 'utf8'),
)
let places = collectPlaces(packageDir, manifest)
let addressCount = 0
if (args.addresses) {
  const addressPayload = JSON.parse(readFileSync(args.addresses, 'utf8'))
  const addresses = Array.isArray(addressPayload)
    ? addressPayload
    : addressPayload.addresses
  places = mergeAddressRecords(places, addresses).filter(place => withinBbox(place, manifest.bbox))
  addressCount = places.filter((place) => place.layer === 'address').length
}
const payload = {
  index_version: manifest.search_index_version || manifest.package_version,
  package_version: manifest.package_version,
  region_code: manifest.region_code,
  places,
}
const database = writeSearchDatabase(
  join(packageDir, 'search.sqlite'),
  {
    regionCode: manifest.region_code,
    packageVersion: manifest.package_version,
    indexVersion: payload.index_version,
    places,
  },
)
let jsonBytes = 0
const jsonPath = join(packageDir, 'search.json')
if (places.length <= MAX_JSON_MIRROR_PLACES) {
  const serialized = JSON.stringify(payload)
  writeFileSync(jsonPath, serialized, 'utf8')
  jsonBytes = Buffer.byteLength(serialized)
} else {
  rmSync(jsonPath, { force: true })
}
manifest.search_format = SEARCH_FORMAT
manifest.search_index_version = payload.index_version
manifest.search_entries = database.entries
manifest.search_bytes = database.bytes
manifest.search_json_bytes = jsonBytes
writeFileSync(
  join(packageDir, 'manifest.json'),
  JSON.stringify(manifest, null, 2),
  'utf8',
)
console.log(JSON.stringify({
  package: packageDir,
  places: places.length,
  addresses: addressCount,
  search_format: SEARCH_FORMAT,
  search_bytes: database.bytes,
  json_mirror_bytes: jsonBytes,
  index_version: payload.index_version,
}, null, 2))

function collectPlaces(root, packageManifest) {
  const seen = new Set()
  const rows = []
  const maxZoom = packageManifest.max_zoom
  for (const tile of listTiles(root, maxZoom)) {
    const bytes = readFileSync(tile.path)
    const decoded = new VectorTile(new PbfReader(bytes))
    for (const [layerName, layer] of Object.entries(decoded.layers)) {
      if (!SEARCH_LAYERS.has(layerName)) continue
      for (let index = 0; index < layer.length; index += 1) {
        const feature = layer.feature(index)
        const place = toPlace(feature, layerName, layer.extent, tile)
        if (!place || !withinBbox(place, packageManifest.bbox)) continue
        const key = place.id || [
          place.name,
          place.lon.toFixed(5),
          place.lat.toFixed(5),
        ].join('|')
        if (seen.has(key)) continue
        seen.add(key)
        rows.push(place)
      }
    }
  }
  return rows.sort((left, right) =>
    layerPriority(left.layer) - layerPriority(right.layer)
    || left.name.localeCompare(right.name, 'zh-CN')
    || left.id.localeCompare(right.id),
  )
}

function toPlace(feature, layerName, extent, tile) {
  const properties = feature.properties || {}
  const name = firstText(properties, NAME_KEYS)
  if (!name) return null
  const point = geometryCenter(feature.loadGeometry())
  if (!point) return null
  const [lon, lat] = tilePointToLonLat(
    tile.z,
    tile.x,
    tile.y,
    point[0],
    point[1],
    extent,
  )
  const sourceClass = String(
    properties.class || properties.subclass || layerName,
  )
  const aliases = unique([
    ...ALIAS_KEYS.map((key) => propertyText(properties[key])),
    propertyText(properties.subclass),
  ]).filter((alias) => alias && alias !== name)
  return {
    id: feature.id === undefined
      ? `${layerName}-${tile.z}-${tile.x}-${tile.y}-${point[0]}-${point[1]}`
      : `${layerName}-${feature.id}`,
    name,
    aliases,
    category: CATEGORY_BY_CLASS.get(sourceClass) || fallbackCategory(layerName),
    address: propertyText(properties.address) || '',
    lon,
    lat,
    layer: layerName,
    source_class: sourceClass,
    rank: Number(properties.rank || 0),
  }
}

function geometryCenter(rings) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const ring of rings) {
    for (const point of ring) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
    }
  }
  if (!Number.isFinite(minX)) return null
  return [(minX + maxX) / 2, (minY + maxY) / 2]
}

function tilePointToLonLat(z, x, y, localX, localY, extent) {
  const count = 2 ** z
  const worldX = (x + localX / extent) / count
  const worldY = (y + localY / extent) / count
  const lon = worldX * 360 - 180
  const mercator = Math.PI * (1 - 2 * worldY)
  const lat = Math.atan(Math.sinh(mercator)) * 180 / Math.PI
  return [lon, lat]
}

function listTiles(root, zoom) {
  const base = join(root, 'tiles', String(zoom))
  const rows = []
  for (const xEntry of readdirSync(base, { withFileTypes: true })) {
    if (!xEntry.isDirectory()) continue
    const x = Number(xEntry.name)
    for (const yEntry of readdirSync(join(base, xEntry.name), {
      withFileTypes: true,
    })) {
      if (!yEntry.isFile() || !yEntry.name.endsWith('.mvt')) continue
      rows.push({
        z: zoom,
        x,
        y: Number(yEntry.name.slice(0, -4)),
        path: join(base, xEntry.name, yEntry.name),
      })
    }
  }
  return rows
}

function firstText(properties, keys) {
  for (const key of keys) {
    const value = propertyText(properties[key])
    if (value) return value
  }
  return ''
}

function propertyText(value) {
  if (value === undefined || value === null) return ''
  const text = String(value).trim()
  return text === 'undefined' ? '' : text
}

function unique(values) {
  return [...new Set(values)]
}

function fallbackCategory(layerName) {
  if (layerName === 'transportation_name') return 'transport'
  if (layerName === 'water_name') return 'water'
  if (layerName === 'poi') return 'other'
  return 'tourism'
}

function layerPriority(layer) {
  return {
    place: 0,
    poi: 1,
    park: 2,
    mountain_peak: 3,
    water_name: 4,
    transportation_name: 5,
  }[layer] ?? 9
}

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (!key.startsWith('--')) continue
    result[key.slice(2)] = argv[index + 1]
    index += 1
  }
  if (!result.package) {
    throw new Error(
      '用法：node tools/build-search-index.mjs --package <目录> '
      + '[--addresses <addresses.json>]',
    )
  }
  return result
}
