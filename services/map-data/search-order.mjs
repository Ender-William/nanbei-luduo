/** JSON 与 SQLite 共用的匹配和排序规则。展示用的两位小数不参与距离排序。 */
export const MAX_RESULTS = 100
const LAYER_PRIORITY = {
  place: 0,
  poi: 1,
  address: 2,
  park: 3,
  mountain_peak: 4,
  water_name: 5,
  transportation_name: 6,
}
export function sortRows(rows, text, sort, center) {
  return rows.sort((left, right) => {
    if (sort === 'distance') {
      const difference = distance(left, center) - distance(right, center)
      if (difference !== 0) return difference
    }
    if (text) {
      const score = relevance(left, text) - relevance(right, text)
      if (score !== 0) return score
    }
    return layerPriority(left.layer) - layerPriority(right.layer)
      || String(left.name).localeCompare(String(right.name), 'zh-CN')
      || String(left.id).localeCompare(String(right.id))
  })
}

function relevance(place, text) {
  const name = normalizeText(place.name)
  const aliases = (Array.isArray(place.aliases) ? place.aliases : [])
    .map(normalizeText)
  let match = 3
  if (name === text || aliases.includes(text)) match = 0
  else if (name.startsWith(text)) match = 1
  else if (aliases.some((alias) => alias.startsWith(text))) match = 2
  const placeBias = place.layer === 'place' ? 0 : 1
  const rank = Number(place.rank) || 999
  return match * 10_000 + placeBias * 1_000 + rank
}

function layerPriority(layer) {
  return LAYER_PRIORITY[layer] ?? 9
}

function distance(place, center) {
  return haversineKm(center[0], center[1], Number(place.lon), Number(place.lat))
}

export function withDistance(place, center) {
  return {
    ...place,
    distance_km: Math.round(distance(place, center) * 100) / 100,
  }
}

function haversineKm(lon1, lat1, lon2, lat2) {
  const radians = Math.PI / 180
  const dLat = (lat2 - lat1) * radians
  const dLon = (lon2 - lon1) * radians
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * radians) * Math.cos(lat2 * radians)
    * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)))
}

export function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
}

export function normalizeLimit(value) {
  const number = Number(value ?? 10)
  if (!Number.isFinite(number) || number < 1) return 10
  return Math.min(Math.floor(number), MAX_RESULTS)
}

/** 地图包闭区间，用于构建索引和筛选旧版 JSON。 */
export function withinBbox(place, bbox) {
  const lon = Number(place.lon)
  const lat = Number(place.lat)
  return Number.isFinite(lon) && Number.isFinite(lat)
    && lon >= bbox[0] && lon <= bbox[2]
    && lat >= bbox[1] && lat <= bbox[3]
}
