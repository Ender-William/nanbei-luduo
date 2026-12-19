/**
 * 从 OSM PBF 构建 Pseudos 区域矢量包。
 *
 * 依赖外部 Planetiler jar（构建期工具，不进入镜像、不提交仓库）：
 *   java -jar planetiler.jar
 * 产物写入运行时数据目录，不进入 Git。
 */

import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

import {
  withCapabilityArgs,
  withPlanetilerBounds,
} from './planetiler-options.mjs'

const args = parseArgs(process.argv.slice(2))
for (const required of ['osm', 'out', 'region-code', 'region-name', 'planetiler']) {
  if (!args[required]) fail(`缺少参数 --${required}`)
}
const osm = resolve(args.osm)
const out = resolve(args.out)
const planetiler = resolve(args.planetiler)
const work = resolve(args.work || `${out}.build`)
const mbtiles = join(work, 'region.mbtiles')
const trimmedMbtiles = join(work, 'region.trimmed.mbtiles')
const addressFile = resolve(
  args.addresses || join(work, 'addresses.json'),
)
const maxzoom = String(args.maxzoom || '14')
const version = args.version || new Date().toISOString().slice(0, 10)
const heap = process.env.PSEUDOS_PLANETILER_HEAP || '-Xmx2g'
if (!/^-Xmx\d+[mMgG]$/.test(heap)) {
  fail(`非法 Planetiler 堆配置：${heap}`)
}
if (!existsSync(osm)) fail(`OSM 文件不存在：${osm}`)
if (!existsSync(planetiler)) fail(`Planetiler jar 不存在：${planetiler}`)
const terrainOptions = [
  'terrain-format',
  'terrain-path',
  'terrain-min-zoom',
  'terrain-max-zoom',
]
const hasTerrainOptions = terrainOptions.some(name => args[name] !== undefined)
if (hasTerrainOptions !== Boolean(args['terrain-dir'])) {
  fail('地形能力参数必须与 --terrain-dir 一起提供')
}
mkdirSync(work, { recursive: true })

let planetilerArgs = [
  heap,
  '-jar',
  planetiler,
  `--osm-path=${osm}`,
  `--output=${mbtiles}`,
  '--force',
  `--maxzoom=${maxzoom}`,
  `--download_dir=${join(work, 'sources')}`,
  `--tmpdir=${join(work, 'tmp')}`,
]
planetilerArgs = withPlanetilerBounds(planetilerArgs, args.bounds)
if (args['no-download'] !== 'true') planetilerArgs.push('--download')
for (const [key, flag] of [
  ['water-polygons', 'water_polygons_path'],
  ['natural-earth', 'natural_earth_path'],
  ['lake-centerlines', 'lake_centerlines_path'],
]) {
  if (!args[key]) continue
  const path = resolve(args[key])
  if (!existsSync(path)) fail(`源文件不存在：${path}`)
  planetilerArgs.push(`--${flag}=${path}`)
}
run('java', planetilerArgs, 'Planetiler 构建失败')
if (!existsSync(mbtiles)) fail('Planetiler 没有生成 MBTiles')

let sourceMbtiles = mbtiles
if (args['no-trim'] !== 'true') {
  run(process.execPath, [
    join(import.meta.dirname, 'trim-mbtiles.mjs'),
    mbtiles,
    trimmedMbtiles,
  ], 'MVT 属性裁剪失败')
  if (!existsSync(trimmedMbtiles)) fail('属性裁剪没有生成 MBTiles')
  sourceMbtiles = trimmedMbtiles
}

const python = process.env.MAP_BUILD_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
if (args['no-addresses'] !== 'true') {
  if (args.addresses) {
    if (!existsSync(addressFile)) fail(`地址文件不存在：${addressFile}`)
  } else {
    run(python, [
      join(import.meta.dirname, 'extract-addresses.py'),
      '--osm', osm,
      '--out', addressFile,
    ], 'OSM 地址提取失败（请安装 map-data/requirements-build.txt）')
  }
}
const extractArgs = withCapabilityArgs([
  join(import.meta.dirname, 'extract_mbtiles.py'),
  '--mbtiles', sourceMbtiles,
  '--out', out,
  '--region-code', args['region-code'],
  '--region-name', args['region-name'],
  '--level', args.level || 'country',
  '--parent-code', args['parent-code'] || '',
  '--version', version,
  '--style-profile', args['style-profile'] || 'default-light',
], args)
run(python, extractArgs, 'MBTiles 转换失败')

if (args['terrain-dir']) {
  const terrainDir = resolve(args['terrain-dir'])
  if (!existsSync(terrainDir)) fail('地形目录不存在：' + terrainDir)
  cpSync(terrainDir, join(out, 'terrain'), { recursive: true })
}

run(process.execPath, [
  join(import.meta.dirname, 'build-search-index.mjs'),
  '--package', out,
  ...(args['no-addresses'] === 'true'
    ? []
    : [
      '--addresses', addressFile,
    ]),
], '搜索索引生成失败')

console.log(JSON.stringify({
  package: out,
  mbtiles: sourceMbtiles,
  trimmed: sourceMbtiles !== mbtiles,
  addresses: args['no-addresses'] === 'true' ? null : addressFile,
  version,
  maxzoom,
}, null, 2))

function run(command, argv, failureMessage) {
  const result = spawnSync(command, argv, {
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) fail(`${failureMessage}：${result.error.message}`)
  if (result.status !== 0) fail(`${failureMessage}（退出码 ${result.status}）`)
}

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    const next = argv[index + 1]
    if (!next || next.startsWith('--')) {
      result[name] = 'true'
      continue
    }
    result[name] = next
    index += 1
  }
  return result
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
