/** 检查跨进程数据的最小结构，允许服务添加扩展字段。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasIdentity(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.region_code === 'string' && value.region_code.length > 0
    && typeof value.package_version === 'string' && value.package_version.length > 0
}

function validPackage(value: unknown) {
  if (!hasIdentity(value) || !Array.isArray(value.bbox)) return false
  const [west, south, east, north] = value.bbox
  return value.bbox.length === 4 && value.bbox.every(Number.isFinite)
    && west < east && south < north && west >= -180 && east <= 180 && south >= -90 && north <= 90
    && Number.isInteger(value.min_zoom) && Number.isInteger(value.max_zoom)
    && Number(value.min_zoom) >= 0 && Number(value.min_zoom) <= Number(value.max_zoom)
    && Number(value.max_zoom) <= 22 && typeof value.style_profile === 'string'
    && (value.style_profiles == null || names(value.style_profiles))
    && (value.vector_layers == null || names(value.vector_layers))
    && (value.terrain == null || validTerrain(value.terrain))
}

function validTerrain(value: unknown) {
  if (!isRecord(value)) return false
  if (value.enabled === false) return true
  return value.enabled === true && (value.format === 'float32' || value.format === 'dem-rgb')
    && typeof value.tile_path === 'string'
    && Number.isInteger(value.min_zoom) && Number.isInteger(value.max_zoom)
    && Number(value.min_zoom) >= 0 && Number(value.min_zoom) <= Number(value.max_zoom)
    && Number(value.max_zoom) <= 22
}

function names(value: unknown) {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function validPlace(value: unknown) {
  return isRecord(value) && typeof value.name === 'string'
    && Number.isFinite(value.lon) && Number.isFinite(value.lat)
}

/** 仅在确认响应结构之后才交给调用方；错误响应由客户端单独解码。 */
export function matchesResponse(path: string, data: unknown): boolean {
  if (!isRecord(data)) return false
  const resource = path.split('?')[0].split('/').pop()
  switch (resource) {
    case 'catalog': return Array.isArray(data.packages) && data.packages.every(validPackage)
    case 'manifest': return hasIdentity(data)
    case 'search': return Array.isArray(data.results) && data.results.every(validPlace)
    case 'feature': return data.feature === null || (isRecord(data.feature)
        && typeof data.feature.layer === 'string' && isRecord(data.feature.properties))
    case 'layers': return Array.isArray(data.layers) && data.layers.every(isRecord)
    case 'capabilities': return names(data.style_profiles) && names(data.vector_layers)
      && validTerrain(data.terrain)
    case 'healthz':
    case 'readyz': return typeof data.service === 'string' && typeof data.status === 'string'
    default: return false
  }
}
