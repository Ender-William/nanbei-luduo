/** 从现有区域包离线派生一个新版本。只在同级临时目录写入，完成后一次发布。 */
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

import { normalizeManifestCapabilities } from '../capabilities.mjs'
import { safeJoin } from '../package-catalog.mjs'
import { validateRegion, validateTile } from '../store.mjs'
import { routeTiles } from './route-tiles.mjs'
import { attachDem, overlaps } from './attach-dem.mjs'
import { extractSearch, recordLayers, regionMetadata } from './regional-extract.mjs'

function nested(parent, child) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

function inspect(options) {
  const input = resolve(options.input), out = resolve(options.out)
  const version = String(options.version ?? '').trim()
  if (nested(input, out) || nested(out, input) || existsSync(out)) {
    throw new Error('输出目录必须是独立且尚不存在的新目录')
  }
  if (options.terrainDir && nested(resolve(options.terrainDir), out)) {
    throw new Error('输出目录不能位于高程来源目录内')
  }
  if (existsSync(join(input, '.active.json'))) throw new Error('输入含活动指针，请传入固定版本目录')
  const data = JSON.parse(readFileSync(safeJoin(input, 'manifest.json'), 'utf8'))
  const manifest = normalizeManifestCapabilities(data)
  validateRegion(manifest.region_code)
  if (!version || version === manifest.package_version) throw new Error('必须指定不同的新版本')
  if (!Number.isInteger(manifest.max_zoom)) throw new Error('无效的最大层级')
  return { input, out, version, manifest: regionMetadata(manifest, options) }
}

function copyDatabase(input, output, manifest) {
  const source = safeJoin(input, 'search.sqlite')
  if (!existsSync(source)) return
  const target = join(output, 'search.sqlite')
  copyFileSync(source, target)
  const db = new DatabaseSync(target)
  try {
    const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all()
      .map(row => [row.key, row.value]))
    if (meta.region_code !== manifest.region_code || meta.package_version !== manifest.source_version) {
      throw new Error('源包与检索区域或版本不一致')
    }
    db.exec('BEGIN')
    db.prepare("UPDATE meta SET value = ? WHERE key IN ('package_version', 'index_version')")
      .run(manifest.package_version)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  manifest.search_bytes = statSync(target).size
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
}

function copySearch(input, output, manifest) {
  const json = safeJoin(input, 'search.json')
  const sqlite = safeJoin(input, 'search.sqlite')
  if (manifest.search_format === 'sqlite-fts5' && !existsSync(sqlite)) throw new Error('缺少 SQLite 索引')
  if (manifest.search_format === 'json' && !existsSync(json)) throw new Error('缺少 JSON 索引')
  if (!existsSync(json) && !existsSync(sqlite)) throw new Error('缺少检索索引')
  copyDatabase(input, output, manifest)
  if (!existsSync(json)) return
  const places = JSON.parse(readFileSync(json, 'utf8'))
  if (!Array.isArray(places.places)) throw new Error('JSON 索引无效')
  const target = join(output, 'search.json')
  writeJson(target, { ...places, package_version: manifest.package_version,
    index_version: manifest.search_index_version })
  manifest.search_json_bytes = statSync(target).size
}

function* files(root, relativePath = '') {
  const folder = join(root, relativePath)
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(relativePath, entry.name)
    if (entry.isDirectory()) yield* files(root, path)
    else if (entry.isFile()) yield path
    else throw new Error('不支持链接或特殊文件')
  }
}

function copyTerrain(input, output, manifest, clip) {
  const root = safeJoin(input, 'terrain')
  if (!existsSync(root)) throw new Error('清单声明了缺失的地形目录')
  let bytes = 0, count = 0, min = Infinity, max = -Infinity
  for (const path of files(root)) {
    const match = /^(\d+)[\\/](\d+)[\\/](\d+)\.(dem|png)$/.exec(path)
    if (!match || (match[4] === 'dem') !== (manifest.terrain.format === 'float32')) throw new Error('地形瓦片路径无效')
    const [z, x, y] = match.slice(1, 4).map(Number)
    validateTile(z, x, y)
    if (clip && !overlaps(manifest.bbox, z, x, y)) continue
    const target = join(output, 'terrain', path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(root, path), target)
    count++
    bytes += statSync(target).size
    min = Math.min(min, z)
    max = Math.max(max, z)
  }
  if (!count && !clip) throw new Error('缺少已声明的高程网格')
  manifest.terrain_count = count
  manifest.terrain_bytes = bytes
  manifest.terrain = count ? { ...manifest.terrain, min_zoom: min, max_zoom: max } : { enabled: false }
}

function tileAddress(path) {
  const match = /^(\d+)[\\/](\d+)[\\/](\d+)\.mvt$/.exec(path)
  if (!match) throw new Error('源瓦片路径无效')
  const [z, x, y] = match.slice(1).map(Number)
  validateTile(z, x, y)
  return { z, x, y, path }
}

async function writeTiles(input, output, manifest, options) {
  const root = safeJoin(input, 'tiles')
  const clip = options.bounds !== undefined
  const minimum = new Map()
  const tiles = [...files(root)].map(tileAddress)
    .filter(t => !clip || overlaps(manifest.bbox, t.z, t.x, t.y)).sort((a, b) => a.z - b.z || a.x - b.x || b.y - a.y)
  if (!tiles.length) throw new Error('源包没有 MVT 瓦片')
  const digest = createHash('sha256')
  const compact = options.compactOverviews ? (await import('./overview.mjs')).compactOverview : null
  const routes = options.routes ? await routeTiles(options.routes, manifest) : null
  let bytes = 0
  for (const tile of tiles) {
    if (tile.z < manifest.min_zoom || tile.z > manifest.max_zoom) throw new Error('瓦片层级超出清单')
    const target = join(output, 'tiles', tile.path)
    mkdirSync(dirname(target), { recursive: true })
    const source = readFileSync(join(root, tile.path))
    const base = compact && tile.z < manifest.max_zoom ? compact(source, tile.z) : source
    const data = routes ? routes.append(base, tile) : base
    if (clip) recordLayers(minimum, manifest.vector_layers, data, tile.z)
    writeFileSync(target, data, { flag: 'wx' })
    bytes += data.length
    digest.update(data)
  }
  const inherited = manifest.vector_layers.filter(id => !clip || id === 'base' || minimum.has(id))
  const vector_layers = [...new Set([...inherited, ...(routes?.layers() ?? [])])]
  const levels = clip ? Object.fromEntries(minimum) : manifest.layer_min_zoom
  return { vector_layers, ...(routes || clip ? { layer_min_zoom: { ...levels, ...routes?.minimums() } } : {}),
    tile_count: tiles.length, total_bytes: bytes, tile_checksum: digest.digest('hex') }
}

/** 输入目录保持原样。检索库保留已有地址和 FTS/RTree，不从图形重新猜测地址。 */
export async function derivePackage(options) {
  const { input, out, version, manifest } = inspect(options)
  const parent = dirname(out)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(join(parent, '.luduo-build-'))
  try {
    const tiles = await writeTiles(input, staging, manifest, options)
    const result = {
      ...manifest, ...tiles, source_version: manifest.package_version, package_version: version,
      search_index_version: version, generated_at: new Date().toISOString(),
    }
    if (options.compactOverviews) result.overview_profile = 'sdk-compact'
    if (options.bounds !== undefined) extractSearch(input, staging, result)
    else copySearch(input, staging, result)
    if (options.terrainDir) attachDem(files(options.terrainDir), staging, result, options)
    else if (manifest.terrain.enabled) copyTerrain(input, staging, result, options.bounds !== undefined)
    writeJson(join(staging, 'manifest.json'), result)
    if (existsSync(out)) throw new Error('输出目录已存在')
    renameSync(staging, out)
    return result
  } catch (error) {
    if (dirname(staging) === parent && basename(staging).startsWith('.luduo-build-')) {
      rmSync(staging, { recursive: true, force: true })
    }
    throw error
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    input: { type: 'string' }, out: { type: 'string' }, version: { type: 'string' },
    routes: { type: 'string' }, bounds: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' },
    'terrain-dir': { type: 'string' }, 'terrain-attribution': { type: 'string' },
    'compact-overviews': { type: 'boolean' }, help: { type: 'boolean' },
  } })
  const usage = 'node tools/derive-package.mjs --input <目录> --out <新目录> --version <版本>'
    + ' [--bounds=西,南,东,北 --code <代码> --name <名称>]'
    + ' [--compact-overviews] [--routes <路线>] [--terrain-dir <高程目录>] [--terrain-attribution <署名>]'
  if (values.help) return console.log(usage)
  if (!values.input || !values.out || !values.version) throw new Error(usage)
  const result = await derivePackage({ ...values, compactOverviews: values['compact-overviews'],
    terrainDir: values['terrain-dir'], terrainAttribution: values['terrain-attribution'] })
  console.log(JSON.stringify(result, null, 2))
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
