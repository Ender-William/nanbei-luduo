/** Organic Maps 标签类别对应的文字色与描边。 */

import type { MapTheme } from '../style/profiles.ts'

export type LabelTone =
  | 'country'
  | 'city'
  | 'district'
  | 'poi'
  | 'road-major'
  | 'road'
  | 'road-minor'

type Rgba = readonly [number, number, number, number]

export interface LabelPalette {
  text: Rgba
  halo: Rgba
}

const PALETTES: Record<LabelTone, Record<MapTheme, LabelPalette>> = {
  country: {
    light: {
      text: [0.549, 0.549, 0.549, 1],
      halo: [0.929, 0.922, 0.859, 0.5],
    },
    dark: {
      text: [0.369, 0.369, 0.369, 1],
      halo: [0.024, 0.024, 0, 0.6],
    },
  },
  city: {
    light: {
      text: [0.4, 0.4, 0.4, 1],
      halo: [1, 1, 1, 0.8],
    },
    dark: {
      text: [0.6, 0.6, 0.6, 1],
      halo: [0.024, 0.024, 0, 0.8],
    },
  },
  district: {
    light: {
      text: [0.498, 0.498, 0.498, 1],
      halo: [1, 1, 1, 0.7],
    },
    dark: {
      text: [0.431, 0.431, 0.431, 1],
      halo: [0.024, 0.024, 0, 0.7],
    },
  },
  poi: {
    light: {
      text: [0.267, 0.267, 0.267, 1],
      halo: [1, 1, 1, 0.7],
    },
    dark: {
      text: [0.651, 0.651, 0.651, 1],
      halo: [0.024, 0.024, 0, 0.7],
    },
  },
  'road-major': {
    light: {
      text: [0.133, 0.133, 0.133, 1],
      halo: [1, 1, 1, 1],
    },
    dark: {
      text: [0.631, 0.631, 0.631, 1],
      halo: [0.024, 0.024, 0, 1],
    },
  },
  road: {
    light: {
      text: [0.2, 0.2, 0.2, 1],
      halo: [0.929, 0.922, 0.859, 0.9],
    },
    dark: {
      text: [0.569, 0.569, 0.569, 1],
      halo: [0.067, 0.067, 0, 0.9],
    },
  },
  'road-minor': {
    light: {
      text: [0.267, 0.267, 0.267, 1],
      halo: [0.929, 0.922, 0.859, 0.9],
    },
    dark: {
      text: [0.502, 0.502, 0.502, 1],
      halo: [0.067, 0.067, 0, 0.9],
    },
  },
}

export function labelPalette(tone: LabelTone, theme: MapTheme): LabelPalette {
  return PALETTES[tone][theme]
}

/**
 * 将文字与描边覆盖率合成为普通 alpha 颜色。
 *
 * 该公式与 WebGL 文字片元着色器保持一致，供 CPU 契约测试验证
 * “描边在下、文字在上”的透明度与颜色结果。
 */
export function compositeLabelColor(
  textCoverage: number,
  haloCoverage: number,
  textColor: Rgba,
  haloColor: Rgba,
): readonly [number, number, number, number] {
  const textAlpha = Math.min(1, Math.max(0, textCoverage)) * textColor[3]
  const haloAlpha = Math.min(1, Math.max(0, haloCoverage)) * haloColor[3]
  const alpha = textAlpha + haloAlpha * (1 - textAlpha)
  if (alpha <= 0) return [0, 0, 0, 0]
  return [
    (textColor[0] * textAlpha
      + haloColor[0] * haloAlpha * (1 - textAlpha)) / alpha,
    (textColor[1] * textAlpha
      + haloColor[1] * haloAlpha * (1 - textAlpha)) / alpha,
    (textColor[2] * textAlpha
      + haloColor[2] * haloAlpha * (1 - textAlpha)) / alpha,
    alpha,
  ]
}
