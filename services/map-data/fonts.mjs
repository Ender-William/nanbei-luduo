/**
 * 服务端字形资源：只提供 Apache-2.0 授权的 WOFF2 字体，字形栅格化仍在浏览器
 * 完成。字体不参与地图包版本，内容摘要作为不可变缓存键。
 */

import { readFileSync } from 'node:fs'
import { resource } from './resource-response.mjs'

const FONT_FACES = [
  {
    file: 'organic-roboto-medium.woff2',
    weight: 500,
    unicode_range: 'U+0000-024F,U+1E00-1EFF,U+2000-206F,U+20A0-20CF',
  },
  {
    file: 'organic-droidsans-fallback.woff2',
    weight: 400,
    unicode_range: [
      'U+2E80-2FFF',
      'U+3000-303F',
      'U+3400-4DBF',
      'U+4E00-9FFF',
      'U+F900-FAFF',
      'U+FF00-FFEF',
    ].join(','),
  },
]

const LEGACY_FONT_FILES = [
  'noto-sans-latin-600.woff2',
  'noto-sans-sc-600.woff2',
]

export const FONT_FILES = Object.freeze([
  ...FONT_FACES.map(face => face.file),
  ...LEGACY_FONT_FILES,
])

const WOFF2_HEADER_BYTES = 48
let builtin

export function loadFontAssets(read) {
  if (!read) {
    builtin ??= loadFontAssets(file => readFileSync(new URL('./assets/' + file, import.meta.url)))
    return builtin
  }
  return new Map(FONT_FILES.map(file => {
    const bytes = read(file)
    if (bytes.length < WOFF2_HEADER_BYTES || bytes.toString('ascii', 0, 4) !== 'wOF2'
      || bytes.readUInt32BE(8) !== bytes.length || !bytes.readUInt16BE(12)) {
      throw new Error('无效的 WOFF2 字体')
    }
    return [file, resource(bytes, 'font/woff2')]
  }))
}

export function buildFontManifest(assets = loadFontAssets()) {
  return {
    family: 'Pseudos Map Sans',
    version: 'organic-roboto-droid-v1',
    license: 'Apache-2.0',
    faces: FONT_FACES.map((face) => ({
      file: face.file,
      sha256: assets.get(face.file).sha256,
      weight: face.weight,
      style: 'normal',
      unicode_range: face.unicode_range,
    })),
  }
}

export function fontAsset(file) {
  return fontResource(file)?.body ?? null
}

export function fontResource(file) {
  return loadFontAssets().get(String(file || '')) ?? null
}
