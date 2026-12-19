/** 把 OSM 地址记录合并到本地检索索引，并保持稳定排序。 */

const LAYER_PRIORITY = {
  place: 0,
  poi: 1,
  address: 2,
  park: 3,
  mountain_peak: 4,
  water_name: 5,
  transportation_name: 6,
}

export function mergeAddressRecords(places, values) {
  const merged = [...places]
  const seen = new Set(merged.map(recordKey))
  for (const value of Array.isArray(values) ? values : []) {
    const record = normalizeAddress(value)
    if (!record) continue
    const key = recordKey(record)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(record)
  }
  return merged.sort((left, right) =>
    layerPriority(left.layer) - layerPriority(right.layer)
    || String(left.name).localeCompare(String(right.name), 'zh-CN')
    || String(left.id).localeCompare(String(right.id)),
  )
}

export function normalizeAddress(value) {
  if (!value || typeof value !== 'object') return null
  const name = String(value.name ?? '').trim()
  const lon = Number(value.lon)
  const lat = Number(value.lat)
  if (
    !name
    || !Number.isFinite(lon)
    || !Number.isFinite(lat)
    || lon < -180
    || lon > 180
    || lat < -90
    || lat > 90
  ) {
    return null
  }
  const aliases = Array.isArray(value.aliases)
    ? value.aliases
      .map((alias) => String(alias ?? '').trim())
      .filter((alias) => alias && alias !== name)
    : []
  return {
    id: String(value.id || `address-${name}-${lon}-${lat}`),
    name,
    aliases: [...new Set(aliases)],
    category: 'other',
    address: String(value.address || name),
    lon,
    lat,
    layer: 'address',
    source_class: 'address',
    rank: 0,
  }
}

function recordKey(record) {
  return [
    record.name,
    Number(record.lon).toFixed(5),
    Number(record.lat).toFixed(5),
  ].join('|')
}

function layerPriority(layer) {
  return LAYER_PRIORITY[layer] ?? 9
}
