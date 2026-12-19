/** 将清单解析与包版本定位放在同一次读取中，避免更新时读到混合版本。 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { normalizeManifestCapabilities } from './capabilities.mjs'
import { SEARCH_FORMAT } from './search-db.mjs'

const REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/
const MAX_ZOOM = 22
const MAX_METADATA_BYTES = 1024 * 1024
const REVISION = /^[0-9a-f]{32}$/

export class MapDataStoreError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}


export function assertRegion(region) {
  if (!REGION_PATTERN.test(String(region || ''))) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '地图区域代码不合法')
  }
}


/** 地图根目录由部署方指定，包内只接受直接成员，避免链接绕出只读挂载。 */
export function safeJoin(root, ...parts) {
  const target = resolve(root, ...parts)
  const path = relative(root, target)
  if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '路径越界')
  }
  let current = root
  for (const member of path.split(sep)) {
    current = resolve(current, member)
    const stats = lstatSync(current, { throwIfNoEntry: false })
    if (!stats) break
    if (stats.isSymbolicLink()) throw invalidManifest('不支持包内符号链接')
  }
  return target
}

function invalidManifest(message) {
  return new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', message)
}

function metadata(path, missing) {
  const stats = lstatSync(path, { throwIfNoEntry: false })
  if (!stats) return missing
  if (!stats.isFile() || stats.size > MAX_METADATA_BYTES) throw invalidManifest('地图元数据无效')
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw invalidManifest('无法读取地图元数据')
  }
}

function activeDirectory(root, region) {
  const anchor = safeJoin(root, region)
  const state = metadata(safeJoin(anchor, '.active.json'), undefined)
  if (state === undefined) return { directory: anchor, pinned: false }
  if (!state || typeof state !== 'object' || Array.isArray(state)
    || (state.deleted !== undefined && typeof state.deleted !== 'boolean')) {
    throw invalidManifest('区域版本指针无效')
  }
  if (state.deleted) throw new MapDataStoreError(404, 'MAP_DATA_PACKAGE_404', '地图包已移除')
  if (state.current === null) return { directory: anchor, pinned: true }
  if (typeof state.current !== 'string' || !REVISION.test(state.current)) {
    throw invalidManifest('区域版本指针无效')
  }
  return { directory: safeJoin(root, '.revisions', state.current, region), pinned: true }
}

function readPackage(root, region, directories) {
  assertRegion(region)
  const { directory, pinned } = activeDirectory(root, region)
  const data = metadata(safeJoin(directory, 'manifest.json'), undefined)
  if (data === undefined) {
    if (pinned) throw invalidManifest('活动版本未找到清单')
    throw new MapDataStoreError(404, 'MAP_DATA_PACKAGE_404', '地图包不存在')
  }
  let manifest
  try {
    manifest = normalizeManifestCapabilities(data)
  } catch {
    throw invalidManifest('地图包能力无效')
  }
  validateManifest(manifest, region)
  // 由读取服务声明传输能力，避免被旧服务或包内不可信的声明误导。
  manifest.layer_filter = true
  directories.set(manifest, directory)
  return manifest
}

function unavailable() {
  return new MapDataStoreError(503, 'MAP_DATA_CATALOG_503', '地图目录暂时不可用')
}

function entries(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
  } catch {
    throw unavailable()
  }
}

/** 就绪探针严格检查所有包。正常查询仍然可用时，隔离单个坏包。 */
export function createPackageCatalog(root) {
  const manifestDirectories = new WeakMap()
  const readManifest = region => readPackage(root, region, manifestDirectories)
  let count = 0

  function readCatalog(strict = false) {
    const packages = []
    let broken = false
    for (const entry of entries(root)) {
      if (!REGION_PATTERN.test(entry.name)) continue
      if (entry.isSymbolicLink()) broken = true
      if (!entry.isDirectory()) continue
      try {
        packages.push(readManifest(entry.name))
      } catch (error) {
        if (error instanceof MapDataStoreError && error.status === 404) continue
        broken = true
      }
    }
    if (broken && (strict || !packages.length)) throw unavailable()
    count = packages.length
    return packages.sort((a, b) => a.region_code.localeCompare(b.region_code))
  }

  return { readCatalog, readManifest, manifestDirectories, lastCount: () => count }
}

function validateManifest(manifest, expectedRegion) {
  if (!manifest || typeof manifest !== 'object') {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 不是对象')
  }
  if (!['mvt', 'pseudos-vector'].includes(manifest.format)) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest format 不合法')
  }
  const bounds = manifest.bbox
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
    || bounds[0] < -180 || bounds[2] > 180 || bounds[1] < -90 || bounds[3] > 90
    || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', '地图包的覆盖范围不合法')
  }
  if (manifest.region_code !== expectedRegion) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 区域不一致')
  }
  if (!String(manifest.package_version || '').trim()) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 缺少版本')
  }
  if (!String(manifest.style_profile || '').trim()) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 缺少样式')
  }
  if (
    manifest.search_format !== undefined
    && manifest.search_format !== 'json'
    && manifest.search_format !== SEARCH_FORMAT
  ) {
    throw new MapDataStoreError(
      500,
      'MAP_DATA_MANIFEST_500',
      'manifest 检索索引格式不合法',
    )
  }
  if (!Number.isInteger(manifest.min_zoom) || !Number.isInteger(manifest.max_zoom)
    || manifest.min_zoom < 0 || manifest.max_zoom > MAX_ZOOM
    || manifest.min_zoom > manifest.max_zoom) {
    throw new MapDataStoreError(500, 'MAP_DATA_MANIFEST_500', 'manifest 层级不合法')
  }
}
