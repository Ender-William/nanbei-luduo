/** 与 Organic Maps 对齐的六个矢量样式档案（profile × theme）。 */

import type { VectorFeature } from '../core/vector-tile.ts'
import { styleAreaFeatureColor } from './area-style.ts'
import { resolveRoadClass } from './line-style.ts'

export type MapTheme = 'light' | 'dark'
export type MapStyleProfile = 'default' | 'vehicle' | 'outdoors'

export const MAP_STYLE_PROFILES: ReadonlyArray<{
  id: MapStyleProfile
  label: string
}> = [
  { id: 'default', label: '默认' },
  { id: 'vehicle', label: '驾车' },
  { id: 'outdoors', label: '户外' },
]

type Rgba = readonly [number, number, number, number]

interface Palette {
  clear: Rgba
  water: Rgba
  green: Rgba
  building: Rgba
  motorway: Rgba
  trunk: Rgba
  trunkWide: Rgba
  primary: Rgba
  primaryWide: Rgba
  primaryHigh: Rgba
  secondary: Rgba
  secondaryWide: Rgba
  path: Rgba
  pedestrian: Rgba
  cycleway: Rgba
  footway: Rgba
  track: Rgba
  road: Rgba
  boundary: Rgba
  waterway: Rgba
  aeroway: Rgba
  point: Rgba
  line: Rgba
  fill: Rgba
}

const PALETTES: Record<
  MapStyleProfile,
  Record<MapTheme, Palette>
> = {
  default: {
    light: {
      clear: [0.89, 0.882, 0.824, 1],
      water: [0.545, 0.827, 0.878, 1],
      green: [0.667, 0.749, 0.396, 1],
      building: [0.788, 0.784, 0.733, 1],
      motorway: [1, 0.451, 0.149, 0.7],
      trunk: [1, 0.451, 0.149, 0.7],
      trunkWide: [1, 0.478, 0.149, 1],
      primary: [1, 0.529, 0.149, 0.7],
      primaryWide: [1, 0.58, 0.251, 1],
      primaryHigh: [1, 0.631, 0.298, 1],
      secondary: [1, 0.698, 0.149, 0.8],
      secondaryWide: [1, 0.749, 0.322, 1],
      path: [0.627, 0.314, 0.071, 1],
      pedestrian: [0.973, 0.973, 0.973, 1],
      cycleway: [0.337, 0.329, 1, 1],
      footway: [0.973, 0.973, 0.973, 1],
      track: [0.388, 0.341, 0.188, 1],
      road: [0.949, 0.949, 0.949, 1],
      boundary: [0.388, 0.388, 0.361, 1],
      waterway: [0.545, 0.827, 0.878, 1],
      aeroway: [0.831, 0.749, 0.949, 1],
      point: [0.85, 0.22, 0.12, 1],
      line: [0.1, 0.35, 0.8, 1],
      fill: [0.25, 0.55, 0.4, 0.8],
    },
    dark: {
      clear: [0, 0, 0, 1],
      water: [0, 0.133, 0.133, 1],
      green: [0.212, 0.239, 0.098, 1],
      building: [0.231, 0.231, 0.231, 1],
      motorway: [0.459, 0.161, 0, 0.7],
      trunk: [0.459, 0.161, 0, 0.7],
      trunkWide: [0.459, 0.176, 0, 1],
      primary: [0.459, 0.204, 0, 0.7],
      primaryWide: [0.459, 0.2, 0, 1],
      primaryHigh: [0.459, 0.22, 0, 1],
      secondary: [0.459, 0.294, 0, 0.8],
      secondaryWide: [0.459, 0.286, 0, 1],
      path: [0.58, 0.29, 0.071, 1],
      pedestrian: [0.302, 0.278, 0.267, 1],
      cycleway: [0.431, 0.239, 0.278, 1],
      footway: [0.294, 0.275, 0.263, 1],
      track: [0.373, 0.325, 0.176, 1],
      road: [0.271, 0.271, 0.271, 1],
      boundary: [0.333, 0.333, 0.333, 1],
      waterway: [0, 0.133, 0.133, 1],
      aeroway: [0.22, 0.176, 0.271, 1],
      point: [0.98, 0.45, 0.18, 1],
      line: [0.5, 0.7, 0.95, 0.95],
      fill: [0.2, 0.42, 0.3, 0.85],
    },
  },
  vehicle: {
    light: {
      clear: [0.89, 0.882, 0.824, 1],
      water: [0.545, 0.827, 0.878, 1],
      green: [0.784, 0.859, 0.678, 1],
      building: [0.831, 0.827, 0.792, 1],
      motorway: [1, 0.569, 0.251, 0.7],
      trunk: [1, 0.569, 0.251, 0.7],
      trunkWide: [1, 0.529, 0.259, 1],
      primary: [1, 0.529, 0.149, 0.7],
      primaryWide: [1, 0.678, 0.341, 1],
      primaryHigh: [1, 0.678, 0.341, 1],
      secondary: [1, 0.749, 0.322, 0.8],
      secondaryWide: [1, 0.749, 0.322, 1],
      path: [0.627, 0.314, 0.071, 1],
      pedestrian: [0.988, 0.988, 0.988, 1],
      cycleway: [0.337, 0.329, 1, 1],
      footway: [0.988, 0.988, 0.988, 1],
      track: [0.388, 0.341, 0.188, 1],
      road: [0.988, 0.988, 0.988, 1],
      boundary: [0.388, 0.388, 0.361, 1],
      waterway: [0.545, 0.827, 0.878, 1],
      aeroway: [0.847, 0.82, 0.91, 1],
      point: [0.9, 0.2, 0.1, 1],
      line: [0.15, 0.3, 0.7, 1],
      fill: [0.4, 0.6, 0.5, 0.6],
    },
    dark: {
      clear: [0.02, 0.02, 0.02, 1],
      water: [0, 0.133, 0.133, 1],
      green: [0.035, 0.059, 0.039, 1],
      building: [0.098, 0.098, 0.098, 1],
      motorway: [0.478, 0.29, 0.184, 0.7],
      trunk: [0.478, 0.29, 0.184, 0.7],
      trunkWide: [0.478, 0.29, 0.176, 1],
      primary: [0.541, 0.353, 0.239, 0.7],
      primaryWide: [0.541, 0.353, 0.239, 1],
      primaryHigh: [0.541, 0.353, 0.239, 1],
      secondary: [0.478, 0.416, 0.341, 0.8],
      secondaryWide: [0.478, 0.416, 0.341, 1],
      path: [0.58, 0.29, 0.071, 1],
      pedestrian: [0.302, 0.278, 0.267, 1],
      cycleway: [0.431, 0.239, 0.278, 1],
      footway: [0.169, 0.157, 0.153, 1],
      track: [0.373, 0.325, 0.176, 1],
      road: [0.353, 0.341, 0.333, 1],
      boundary: [0.298, 0.298, 0.298, 1],
      waterway: [0, 0.133, 0.133, 1],
      aeroway: [0.106, 0.094, 0.129, 1],
      point: [1, 0.5, 0.18, 1],
      line: [0.55, 0.75, 1, 0.95],
      fill: [0.2, 0.38, 0.3, 0.8],
    },
  },
  outdoors: {
    light: {
      clear: [0.89, 0.882, 0.824, 1],
      water: [0.545, 0.827, 0.878, 1],
      green: [0.667, 0.749, 0.396, 1],
      building: [0.788, 0.784, 0.733, 1],
      motorway: [1, 0.451, 0.149, 0.7],
      trunk: [1, 0.451, 0.149, 0.7],
      trunkWide: [1, 0.478, 0.149, 1],
      primary: [1, 0.529, 0.149, 0.7],
      primaryWide: [1, 0.58, 0.251, 1],
      primaryHigh: [1, 0.631, 0.298, 1],
      secondary: [1, 0.698, 0.149, 0.8],
      secondaryWide: [1, 0.749, 0.322, 1],
      path: [0.627, 0.314, 0.071, 1],
      pedestrian: [0.973, 0.973, 0.973, 1],
      cycleway: [0.325, 0.302, 0.922, 1],
      footway: [0.973, 0.973, 0.973, 1],
      track: [0.388, 0.341, 0.188, 1],
      road: [0.949, 0.949, 0.949, 1],
      boundary: [0.388, 0.388, 0.361, 1],
      waterway: [0.545, 0.827, 0.878, 1],
      aeroway: [0.831, 0.749, 0.949, 1],
      point: [0.75, 0.3, 0.1, 1],
      line: [0.2, 0.45, 0.2, 1],
      fill: [0.35, 0.55, 0.3, 0.75],
    },
    dark: {
      clear: [0, 0, 0, 1],
      water: [0, 0.133, 0.133, 1],
      green: [0.212, 0.239, 0.098, 1],
      building: [0.231, 0.231, 0.231, 1],
      motorway: [0.459, 0.161, 0, 0.7],
      trunk: [0.459, 0.161, 0, 0.7],
      trunkWide: [0.459, 0.176, 0, 1],
      primary: [0.459, 0.204, 0, 0.7],
      primaryWide: [0.459, 0.2, 0, 1],
      primaryHigh: [0.459, 0.22, 0, 1],
      secondary: [0.459, 0.294, 0, 0.8],
      secondaryWide: [0.459, 0.286, 0, 1],
      path: [0.58, 0.29, 0.071, 1],
      pedestrian: [0.302, 0.278, 0.267, 1],
      cycleway: [0.431, 0.239, 0.278, 1],
      footway: [0.294, 0.275, 0.263, 1],
      track: [0.373, 0.325, 0.176, 1],
      road: [0.271, 0.271, 0.271, 1],
      boundary: [0.333, 0.333, 0.333, 1],
      waterway: [0, 0.133, 0.133, 1],
      aeroway: [0.22, 0.176, 0.271, 1],
      point: [0.95, 0.45, 0.18, 1],
      line: [0.5, 0.75, 0.4, 0.95],
      fill: [0.2, 0.38, 0.24, 0.8],
    },
  },
}

export function normalizeStyleProfile(value: unknown): MapStyleProfile {
  return value === 'vehicle' || value === 'outdoors' ? value : 'default'
}

export function styleClearColor(
  profile: MapStyleProfile,
  theme: MapTheme,
): Rgba {
  return PALETTES[profile][theme].clear
}

export function styleFeatureColor(
  layerName: string,
  feature: VectorFeature,
  profile: MapStyleProfile,
  theme: MapTheme,
  zoom = 9,
): Rgba {
  const palette = PALETTES[profile][theme]
  const thematicColor = thematicLayerColor(layerName, feature, theme)
  if (thematicColor) return thematicColor
  const kind = feature.properties.kind
  const areaColor = styleAreaFeatureColor(
    layerName,
    feature,
    profile,
    theme,
    zoom,
  )
  if (areaColor) return areaColor
  if (kind === 'water' || layerName === 'water') return palette.water
  if (
    kind === 'park'
    || layerName === 'park'
    || layerName === 'landcover'
    || layerName === 'landuse'
  ) {
    return palette.green
  }
  if (layerName === 'transportation') {
    return styleRoadColor(palette, resolveRoadClass(feature.properties), zoom)
  }
  if (layerName === 'boundary') return palette.boundary
  if (layerName === 'waterway') return palette.waterway
  if (layerName === 'aeroway') return palette.aeroway
  if (feature.type === 'point') return palette.point
  if (feature.type === 'line') return palette.line
  return palette.fill
}

function thematicLayerColor(
  layerName: string,
  feature: VectorFeature,
  theme: MapTheme,
): Rgba | null {
  if (layerName === 'terrain') return terrainColor(feature, theme)
  if (layerName === 'transit') {
    return parseColor(feature.properties.colour ?? feature.properties.color)
      ?? (theme === 'dark'
        ? [0.85, 0.45, 1, 0.95]
        : [0.6, 0.16, 0.72, 0.95])
  }
  if (layerName === 'hiking_routes') {
    return theme === 'dark'
      ? [0.4, 0.75, 0.45, 0.95]
      : [0.16, 0.55, 0.22, 0.95]
  }
  if (layerName === 'cycling_routes') {
    return theme === 'dark'
      ? [0.45, 0.65, 1, 0.95]
      : [0.16, 0.38, 0.85, 0.95]
  }
  return null
}

function terrainColor(feature: VectorFeature, theme: MapTheme): Rgba {
  const shade = Math.min(1, Math.max(0, Number(feature.properties.shade) || 0))
  const low = theme === 'dark'
    ? [0.08, 0.12, 0.08, 0.96] as const
    : [0.78, 0.73, 0.55, 0.96] as const
  const high = theme === 'dark'
    ? [0.38, 0.55, 0.32, 0.96] as const
    : [0.24, 0.5, 0.24, 0.96] as const
  return [
    low[0] + (high[0] - low[0]) * shade,
    low[1] + (high[1] - low[1]) * shade,
    low[2] + (high[2] - low[2]) * shade,
    low[3] + (high[3] - low[3]) * shade,
  ]
}

function parseColor(value: unknown): Rgba | null {
  const text = String(value || '').trim()
  const match = /^#([0-9a-f]{6})$/i.exec(text)
  if (!match) return null
  const hex = match[1]
  return [
    Number.parseInt(hex.slice(0, 2), 16) / 255,
    Number.parseInt(hex.slice(2, 4), 16) / 255,
    Number.parseInt(hex.slice(4, 6), 16) / 255,
    0.95,
  ]
}

function styleRoadColor(
  palette: Palette,
  roadClass: string,
  zoom: number,
): Rgba {
  const majorColor = styleMajorRoadColor(palette, roadClass, zoom)
  if (majorColor) return majorColor
  const auxiliaryColor = styleAuxiliaryRoadColor(palette, roadClass, zoom)
  return auxiliaryColor ?? palette.road
}

function styleMajorRoadColor(
  palette: Palette,
  roadClass: string,
  zoom: number,
): Rgba | null {
  if (roadClass === 'motorway' || roadClass === 'trunk') {
    return withAlpha(
      zoom >= 10 ? palette.trunkWide : palette.trunk,
      zoom <= 6 ? 0.3 : zoom <= 12 ? 0.7 : zoom <= 14 ? 0.85 : 1,
    )
  }
  if (
    roadClass === 'motorway_link'
    || roadClass === 'trunk_link'
    || roadClass === 'primary'
    || roadClass === 'primary_link'
  ) {
    return withAlpha(
      roadClass.endsWith('_link') || zoom <= 10
        ? palette.primary
        : zoom <= 14 ? palette.primaryWide : palette.primaryHigh,
      zoom <= 12 ? 0.7 : zoom <= 14 ? 0.85 : 1,
    )
  }
  if (roadClass === 'secondary' || roadClass === 'secondary_link') {
    return withAlpha(
      zoom <= 12 ? palette.secondary : palette.secondaryWide,
      zoom <= 12 ? 0.8 : zoom <= 14 ? 0.9 : 1,
    )
  }
  return null
}

function styleAuxiliaryRoadColor(
  palette: Palette,
  roadClass: string,
  zoom: number,
): Rgba | null {
  if (roadClass === 'path' || roadClass === 'footway') {
    const alpha = roadClass === 'path'
      ? zoom < 14 ? 1 : zoom >= 18 ? 0.8 : 0.6
      : zoom < 15 ? 1 : zoom >= 18 ? 1 : 0.75
    return withAlpha(
      roadClass === 'path' ? palette.path : palette.footway,
      alpha,
    )
  }
  if (roadClass === 'pedestrian') {
    return withAlpha(palette.pedestrian, 0.85)
  }
  if (roadClass === 'cycleway') {
    return withAlpha(
      palette.cycleway,
      zoom <= 13 ? 0.3 : zoom <= 14 ? 0.4 : zoom <= 15
        ? 0.5 : zoom <= 17 ? 0.6 : zoom <= 18 ? 0.8 : 1,
    )
  }
  if (roadClass === 'steps') {
    return withAlpha(palette.footway, zoom < 17 ? 0.85 : 1)
  }
  if (roadClass === 'track') {
    return withAlpha(palette.track, zoom < 18 ? 0.6 : 0.8)
  }
  return null
}

function withAlpha(color: Rgba, alpha: number): Rgba {
  return [color[0], color[1], color[2], alpha]
}
