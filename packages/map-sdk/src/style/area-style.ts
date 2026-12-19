/** Organic Maps 对齐的底图面要素分类着色。 */

import type { VectorFeature } from '../core/vector-tile.ts'

export type AreaStyleProfile = 'default' | 'vehicle' | 'outdoors'
export type AreaStyleTheme = 'light' | 'dark'
export type Rgba = readonly [number, number, number, number]

interface AreaPalette {
  background: Rgba
  grass0: Rgba
  grass1: Rgba
  grass2: Rgba
  grass3: Rgba
  grass4: Rgba
  grass5: Rgba
  green1b: Rgba
  flowers: Rgba
  forest: Rgba
  protectedArea: Rgba
  school: Rgba
  hospital: Rgba
  industrial: Rgba
  sport: Rgba
  parking: Rgba
  farmland: Rgba
  farmyard: Rgba
  beach: Rgba
  wetland: Rgba
  rock: Rgba
  building0: Rgba
  building1: Rgba
  fallback: Rgba
}

const COLOR = (hex: string, alpha = 1): Rgba => [
  Number.parseInt(hex.slice(1, 3), 16) / 255,
  Number.parseInt(hex.slice(3, 5), 16) / 255,
  Number.parseInt(hex.slice(5, 7), 16) / 255,
  alpha,
]

const DEFAULT_LIGHT: AreaPalette = {
  background: COLOR('#E3E1D2'),
  grass0: COLOR('#CFD5A8'),
  grass1: COLOR('#C6CF93'),
  grass2: COLOR('#BCC87E'),
  grass3: COLOR('#B3C471'),
  grass4: COLOR('#AEC26B'),
  grass5: COLOR('#B0C270'),
  green1b: COLOR('#C1CC89'),
  flowers: COLOR('#B3C471'),
  forest: COLOR('#AABF65'),
  protectedArea: COLOR('#888C38', 0.2),
  school: COLOR('#F8E4BA'),
  hospital: COLOR('#F8D9D9'),
  industrial: COLOR('#E4E2EB'),
  sport: COLOR('#D1CDA7'),
  parking: COLOR('#F2F2BC'),
  farmland: COLOR('#E4DEAD'),
  farmyard: COLOR('#E5D6AC'),
  beach: COLOR('#FCEC7E'),
  wetland: COLOR('#C9DDD6'),
  rock: COLOR('#D9D2BF'),
  building0: COLOR('#C9C8BB'),
  building1: COLOR('#C2C0B3'),
  fallback: COLOR('#AABF65'),
}

const DEFAULT_DARK: AreaPalette = {
  background: COLOR('#000000'),
  grass0: COLOR('#0F1400'),
  grass1: COLOR('#131900'),
  grass2: COLOR('#141C00'),
  grass3: COLOR('#141C00'),
  grass4: COLOR('#141C00'),
  grass5: COLOR('#141C00'),
  green1b: COLOR('#2A2F14'),
  flowers: COLOR('#3D451C'),
  forest: COLOR('#141C00'),
  protectedArea: COLOR('#2F4000', 0.2),
  school: COLOR('#261F13'),
  hospital: COLOR('#261916'),
  industrial: COLOR('#191419'),
  sport: COLOR('#2A2A24'),
  parking: COLOR('#1F1B1B'),
  farmland: COLOR('#151500'),
  farmyard: COLOR('#212106'),
  beach: COLOR('#28281A'),
  wetland: COLOR('#001919'),
  rock: COLOR('#302A2A'),
  building0: COLOR('#3B3B3B'),
  building1: COLOR('#424242'),
  fallback: COLOR('#363D19'),
}

const VEHICLE_LIGHT: AreaPalette = {
  ...DEFAULT_LIGHT,
  grass0: COLOR('#C6D9AB'),
  grass1: COLOR('#C6D9AB'),
  grass2: COLOR('#C6D9AB'),
  grass3: COLOR('#C6D9AB'),
  grass4: COLOR('#C6D9AB'),
  grass5: COLOR('#C6D9AB'),
  forest: COLOR('#C8DBAD'),
  school: DEFAULT_LIGHT.background,
  sport: DEFAULT_LIGHT.sport,
  industrial: COLOR('#E1DCE3'),
  parking: COLOR('#F2F2CE'),
  farmland: COLOR('#EDEDC3'),
  farmyard: COLOR('#E8DABB'),
  building0: COLOR('#D4D3CA'),
  building1: COLOR('#C7C6BF'),
  fallback: COLOR('#C8DBAD'),
}

const VEHICLE_DARK: AreaPalette = {
  ...DEFAULT_DARK,
  grass0: COLOR('#090F0A'),
  grass1: COLOR('#090F0A'),
  grass2: COLOR('#090F0A'),
  grass3: COLOR('#090F0A'),
  grass4: COLOR('#090F0A'),
  grass5: COLOR('#090F0A'),
  forest: COLOR('#090F0A'),
  industrial: COLOR('#0D0A0D'),
  parking: COLOR('#191509'),
  building0: COLOR('#191919'),
  building1: COLOR('#1D1D1D'),
  fallback: COLOR('#090F0A'),
}

const AREA_PALETTES: Record<
  AreaStyleProfile,
  Record<AreaStyleTheme, AreaPalette>
> = {
  default: { light: DEFAULT_LIGHT, dark: DEFAULT_DARK },
  vehicle: { light: VEHICLE_LIGHT, dark: VEHICLE_DARK },
  outdoors: { light: DEFAULT_LIGHT, dark: DEFAULT_DARK },
}

const BACKGROUND_LANDUSES = new Set([
  'commercial',
  'neighbourhood',
  'quarter',
  'residential',
  'retail',
  'suburb',
])

const SCHOOL_LANDUSES = new Set([
  'college',
  'education',
  'kindergarten',
  'library',
  'school',
  'university',
])

const INDUSTRIAL_LANDUSES = new Set([
  'construction',
  'garages',
  'industrial',
  'landfill',
  'military',
  'quarry',
  'railway',
])

const SPORT_LANDUSES = new Set([
  'pitch',
  'playground',
  'recreation_ground',
  'stadium',
  'track',
])

/** 返回面图层样式；非面样式返回 null 交给通用调色板。 */
export function styleAreaFeatureColor(
  layerName: string,
  feature: VectorFeature,
  profile: AreaStyleProfile,
  theme: AreaStyleTheme,
  zoom: number,
): Rgba | null {
  const palette = AREA_PALETTES[profile][theme]
  if (layerName === 'building') return buildingColor(palette, zoom)
  if (layerName === 'park') return palette.protectedArea
  if (layerName === 'landcover') {
    return landcoverColor(palette, feature, zoom)
  }
  if (layerName === 'landuse') {
    return landuseColor(palette, feature, zoom)
  }
  return null
}

function buildingColor(palette: AreaPalette, zoom: number): Rgba {
  if (zoom >= 17) return palette.building1
  if (zoom < 14) return palette.building0
  const color = palette.building0
  if (zoom >= 16) return withAlpha(color, 0.8)
  if (zoom >= 15) return withAlpha(color, 0.6)
  return withAlpha(color, 0.5)
}

function landcoverColor(
  palette: AreaPalette,
  feature: VectorFeature,
  zoom: number,
): Rgba {
  const sourceClass = String(feature.properties.class || '')
  const subclass = String(feature.properties.subclass || '')
  return landcoverSubclassColor(palette, subclass, zoom)
    ?? landcoverClassColor(palette, sourceClass, zoom)
    ?? palette.fallback
}

function landcoverSubclassColor(
  palette: AreaPalette,
  subclass: string,
  zoom: number,
): Rgba | null {
  if (subclass === 'garden') return vegetationColor(palette, zoom)
  if (subclass === 'forest' || subclass === 'wood') {
    return vegetationColor(palette, zoom)
  }
  if (subclass === 'park') return zoom >= 16 ? palette.grass2 : palette.grass1
  if (subclass === 'scrub' || subclass === 'shrubbery') {
    return zoom >= 16 ? palette.grass3 : palette.grass2
  }
  if (subclass === 'flowerbed') return palette.flowers
  if (subclass === 'grassland') {
    return zoom >= 16 ? palette.green1b : palette.grass0
  }
  if (subclass === 'grass') return zoom >= 16 ? palette.grass1 : palette.grass0
  if (
    subclass === 'allotments'
    || subclass === 'golf_course'
    || subclass === 'meadow'
    || subclass === 'orchard'
    || subclass === 'recreation_ground'
    || subclass === 'village_green'
    || subclass === 'vineyard'
  ) {
    return palette.grass1
  }
  if (subclass === 'farmland') return palette.farmland
  if (
    subclass === 'beach'
    || subclass === 'sand'
    || subclass === 'shingle'
  ) {
    return palette.beach
  }
  if (subclass === 'wetland' || subclass === 'tidalflat') {
    return palette.wetland
  }
  if (subclass === 'bare_rock' || subclass === 'rock') return palette.rock
  return null
}

function landcoverClassColor(
  palette: AreaPalette,
  sourceClass: string,
  zoom: number,
): Rgba | null {
  if (sourceClass === 'wood' || sourceClass === 'forest') {
    return vegetationColor(palette, zoom)
  }
  if (sourceClass === 'grass') {
    return zoom >= 16 ? palette.grass1 : palette.grass0
  }
  if (sourceClass === 'farmland') return palette.farmland
  if (sourceClass === 'sand') return palette.beach
  if (sourceClass === 'wetland') return palette.wetland
  if (sourceClass === 'rock') return palette.rock
  return null
}

function landuseColor(
  palette: AreaPalette,
  feature: VectorFeature,
  _zoom: number,
): Rgba {
  const sourceClass = String(feature.properties.class || '')
  if (BACKGROUND_LANDUSES.has(sourceClass)) return palette.background
  if (SCHOOL_LANDUSES.has(sourceClass)) return palette.school
  if (sourceClass === 'hospital' || sourceClass === 'healthcare') {
    return palette.hospital
  }
  if (INDUSTRIAL_LANDUSES.has(sourceClass)) return palette.industrial
  if (SPORT_LANDUSES.has(sourceClass)) return palette.sport
  if (sourceClass === 'parking' || sourceClass === 'bus_station') {
    return palette.parking
  }
  if (sourceClass === 'cemetery') return withAlpha(palette.grass2, 0.85)
  if (sourceClass === 'churchyard') return palette.background
  if (sourceClass === 'farmland') return palette.farmland
  if (sourceClass === 'farmyard') return palette.farmyard
  if (sourceClass === 'park') return palette.grass1
  return palette.fallback
}

function vegetationColor(palette: AreaPalette, zoom: number): Rgba {
  if (zoom >= 16) return palette.forest
  if (zoom >= 15) return palette.grass5
  if (zoom >= 14) return palette.grass4
  if (zoom >= 13) return palette.grass3
  if (zoom >= 12) return palette.grass2
  if (zoom >= 10) return palette.grass1
  return palette.grass0
}

function withAlpha(color: Rgba, alpha: number): Rgba {
  return [color[0], color[1], color[2], alpha]
}
