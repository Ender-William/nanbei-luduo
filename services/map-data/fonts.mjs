/**
 * 服务端字形资源：只提供 Apache-2.0 授权的 WOFF2 字体，字形栅格化仍在浏览器
 * 完成。字体不参与地图包版本，资源名本身作为不可变缓存键。
 */

import { readFileSync } from 'node:fs'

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

const ASSETS = new Map([
  ...FONT_FACES,
  ...LEGACY_FONT_FILES.map((file) => ({ file })),
].map(({ file }) => [
  file,
  readFileSync(new URL(`./assets/${file}`, import.meta.url)),
]))

export function buildFontManifest() {
  return {
    family: 'Pseudos Map Sans',
    version: 'organic-roboto-droid-v1',
    license: 'Apache-2.0',
    faces: FONT_FACES.map((face) => ({
      file: face.file,
      weight: face.weight,
      style: 'normal',
      unicode_range: face.unicode_range,
    })),
  }
}

export function fontAsset(file) {
  return ASSETS.get(String(file || '')) ?? null
}
