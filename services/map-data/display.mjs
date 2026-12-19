/** 在启动阶段加载独立的只读快照。显示目录不参与模块解析，也不用于拼接用户请求。 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildFontManifest, FONT_FILES, loadFontAssets } from './fonts.mjs'
import { loadRegionCatalog, parseRegionCatalog } from './regions.mjs'
import { resource } from './resource-response.mjs'

const CATALOG = 'catalog/organic-maps-regions.json'
const ASSETS = [...FONT_FILES, 'APACHE-2.0.txt', 'FONT-NOTICES.md', 'OFL.txt']
const FILES = [CATALOG, ...ASSETS.map(name => 'assets/' + name)]
const MAX_RECORD_BYTES = 4096
const MAX_FILE_BYTES = 32 * 1024 * 1024

function checkDirectory(path) {
  const entry = lstatSync(path)
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error('显示目录无效或包含链接')
  }
}

function read(root, name, limit) {
  const path = join(root, name)
  const entry = lstatSync(path)
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > limit) {
    throw new Error('显示文件无效、超限或包含链接')
  }
  const data = readFileSync(path)
  if (data.length !== entry.size) throw new Error('显示文件在读取时发生变化')
  return data
}

function verifiedFiles(root, record) {
  const expected = record?.output_files
  if (!expected || Object.keys(expected).length !== FILES.length
    || !FILES.every(name => Object.hasOwn(expected, name))) {
    throw new Error('显示文件清单不完整，请重新生成显示资源')
  }
  const files = new Map()
  for (const name of FILES) {
    const data = read(root, name, MAX_FILE_BYTES)
    if (createHash('sha256').update(data).digest('hex') !== expected[name]) {
      throw new Error('显示文件摘要不符 ' + name)
    }
    files.set(name, data)
  }
  return files
}

function snapshot(catalog, fonts) {
  return {
    catalog: resource(catalog),
    manifest: resource(buildFontManifest(fonts)),
    fonts,
  }
}

export function createDisplay({ displayRoot, regionCatalog }) {
  if (!displayRoot) return snapshot(regionCatalog ?? loadRegionCatalog(), loadFontAssets())
  if (regionCatalog != null) throw new Error('不能同时指定显示目录与区域目录对象')
  const root = resolve(displayRoot)
  for (const name of ['', 'assets', 'catalog']) checkDirectory(join(root, name))
  const record = JSON.parse(read(root, 'display-sources.json', MAX_RECORD_BYTES))
  const files = verifiedFiles(root, record)
  const catalog = parseRegionCatalog(files.get(CATALOG))
  if (record.revision !== catalog.revision) throw new Error('区域目录版本与清单不符')
  return snapshot(catalog, loadFontAssets(name => files.get('assets/' + name)))
}
