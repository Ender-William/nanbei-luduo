/** 校验 map-data 不依赖服务端地图栅格渲染。 */

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FORBIDDEN_DEPENDENCIES = [
  'sharp',
  'canvas',
  '@napi-rs/canvas',
  'skia-canvas',
  'mapnik',
  'jimp',
]
const RASTER_MIME = /image\/(?:png|jpe?g|webp|gif|avif)/i
const RASTER_TILE_EXTENSION = /\.(?:png|jpe?g|webp|gif|avif)\b/i

/**
 * 返回架构违规项；files 为生产源码相对路径到文本内容的映射。
 */
export function findRasterBoundaryViolations({ packageJson, files }) {
  const violations = []
  let manifest
  try {
    manifest = JSON.parse(packageJson)
  } catch {
    return ['package.json 不是合法 JSON']
  }
  const dependencies = {
    ...(manifest.dependencies || {}),
    ...(manifest.devDependencies || {}),
    ...(manifest.optionalDependencies || {}),
  }
  for (const dependency of FORBIDDEN_DEPENDENCIES) {
    if (dependency in dependencies) {
      violations.push(`禁止地图栅格依赖：${dependency}`)
    }
  }
  for (const [file, content] of Object.entries(files)) {
    const rasterMime = content.match(RASTER_MIME)
    if (rasterMime) {
      violations.push(`${file} 声明了地图栅格 MIME：${rasterMime[0]}`)
    }
    const rasterExtension = content.match(RASTER_TILE_EXTENSION)
    if (rasterExtension) {
      violations.push(
        `${file} 出现地图栅格扩展名：${rasterExtension[0]}`,
      )
    }
  }
  return violations
}

function productionSources(root) {
  return Object.fromEntries(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
      .map((entry) => [
        entry.name,
        readFileSync(join(root, entry.name), 'utf8'),
      ]),
  )
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const violations = findRasterBoundaryViolations({
    packageJson: readFileSync(join(root, 'package.json'), 'utf8'),
    files: productionSources(root),
  })
  if (violations.length > 0) {
    console.error(violations.join('\n'))
    process.exitCode = 1
    return
  }
  console.log('map-data raster boundary: ok')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main()
}
