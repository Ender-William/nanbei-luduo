/** 地图包能力契约的规范化与校验。 */

const CAPABILITY_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TERRAIN_FORMATS = new Set(['float32', 'dem-rgb'])
const MAX_ZOOM = 22

const DEFAULT_STYLE_PROFILES = ['default', 'vehicle', 'outdoors']
const DEFAULT_VECTOR_LAYERS = ['base']
const LAYER_DEFINITIONS = {
  base: {
    label: '基础底图',
    required_properties: [],
  },
  hiking_routes: {
    label: '徒步路线',
    required_properties: [
      'route', 'network', 'ref', 'sac_scale', 'surface', 'foot',
    ],
  },
  cycling_routes: {
    label: '骑行路线',
    required_properties: [
      'route', 'network', 'ref', 'surface', 'bicycle', 'oneway',
    ],
  },
  transit: {
    label: '公共交通',
    required_properties: [
      'route', 'network', 'ref', 'colour', 'operator', 'station',
    ],
  },
}

/**
 * 为旧地图包补齐能力字段，并校验新能力的结构。
 *
 * 旧包只声明 style_profile 时仍按基础底图处理，避免升级服务后
 * 已安装包无法被读取。
 */
export function normalizeManifestCapabilities(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('manifest 能力字段必须来自对象')
  }
  const styleProfiles = normalizeNames(
    manifest.style_profiles,
    inferStyleProfiles(manifest.style_profile),
    'style_profiles',
  )
  const vectorLayers = normalizeNames(
    manifest.vector_layers,
    DEFAULT_VECTOR_LAYERS,
    'vector_layers',
  )
  return {
    ...manifest,
    style_profiles: styleProfiles,
    vector_layers: vectorLayers,
    terrain: normalizeTerrain(manifest.terrain, manifest.region_code),
  }
}

/** 返回可直接提供给 API 消费方的能力摘要。 */
export function manifestCapabilities(manifest) {
  const normalized = normalizeManifestCapabilities(manifest)
  return {
    style_profiles: normalized.style_profiles,
    vector_layers: normalized.vector_layers,
    terrain: normalized.terrain,
  }
}

/** 返回包中已声明的矢量图层数据契约。 */
export function manifestLayers(manifest) {
  const normalized = normalizeManifestCapabilities(manifest)
  return normalized.vector_layers.map((id) => {
    const definition = LAYER_DEFINITIONS[id]
    return {
      id,
      label: definition?.label ?? id,
      source: 'mvt',
      required_properties: definition?.required_properties ?? [],
    }
  })
}

function inferStyleProfiles(value) {
  const profile = String(value || '').toLocaleLowerCase()
  if (profile.startsWith('vehicle')) return ['vehicle']
  if (profile.startsWith('outdoors')) return ['outdoors']
  return DEFAULT_STYLE_PROFILES
}

function normalizeNames(value, fallback, field) {
  if (value === undefined || value === null) return [...fallback]
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(field + ' 必须是非空数组')
  }
  const names = []
  for (const item of value) {
    const name = String(item || '').trim().toLocaleLowerCase()
    if (!CAPABILITY_NAME_PATTERN.test(name)) {
      throw new Error(field + ' 含有不合法名称')
    }
    if (!names.includes(name)) names.push(name)
  }
  return names
}

function normalizeTerrain(value, region) {
  if (value === undefined || value === null || value === false) {
    return { enabled: false }
  }
  if (!value || typeof value !== 'object') {
    throw new Error('terrain 必须是对象')
  }
  if (!value.enabled) return { enabled: false }
  const format = String(value.format || '').trim().toLocaleLowerCase()
  const tilePath = String(value.tile_path || '').trim()
  const minZoom = value.min_zoom
  const maxZoom = value.max_zoom
  const extension = format === 'dem-rgb' ? 'png' : 'dem'
  const canonicalPath = new RegExp(
    '^/v1/packages/[^/]+/terrain/\\{z\\}/\\{x\\}/\\{y\\}\\.' + extension + '$',
  )
  if (!TERRAIN_FORMATS.has(format)
    || !canonicalPath.test(tilePath)
    || (region && tilePath.split('/')[3] !== region)
    || !validZoom(minZoom)
    || !validZoom(maxZoom)
    || minZoom > maxZoom) {
    throw new Error('terrain 字段不合法')
  }
  return {
    enabled: true,
    format,
    tile_path: tilePath,
    min_zoom: minZoom,
    max_zoom: maxZoom,
  }
}

function validZoom(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_ZOOM
}
