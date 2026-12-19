import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAP_STYLE_PROFILES,
  normalizeStyleProfile,
  styleClearColor,
  styleFeatureColor,
  type MapStyleProfile,
  type MapTheme,
} from '../src/style/profiles.ts'

const FEATURE = {
  type: 'line' as const,
  id: 1,
  geometry: [],
  properties: { class: 'motorway' },
}

function rgba(hex: string): number[] {
  return [
    Number.parseInt(hex.slice(1, 3), 16) / 255,
    Number.parseInt(hex.slice(3, 5), 16) / 255,
    Number.parseInt(hex.slice(5, 7), 16) / 255,
    1,
  ]
}

function assertRgba(actual: readonly number[], hex: string): void {
  const expected = rgba(hex)
  actual.forEach((value, index) => {
    assert.ok(
      Math.abs(value - expected[index]) <= 0.002,
      `${index}: ${value} != ${expected[index]}`,
    )
  })
}

function assertRgbaAlpha(
  actual: readonly number[],
  hex: string,
  alpha: number,
): void {
  const expected = rgba(hex)
  expected[3] = alpha
  actual.forEach((value, index) => {
    assert.ok(
      Math.abs(value - expected[index]) <= 0.002,
      `${index}: ${value} != ${expected[index]}`,
    )
  })
}

test('six style combinations expose the reference clear-color families', () => {
  const colors = new Set<string>()
  for (const profile of MAP_STYLE_PROFILES) {
    for (const theme of ['light', 'dark'] as MapTheme[]) {
      const color = styleClearColor(profile.id, theme)
      assert.equal(color.length, 4)
      colors.add(JSON.stringify(color))
    }
  }
  assert.equal(colors.size, 3)
  assert.deepEqual(
    styleClearColor('outdoors', 'light'),
    styleClearColor('default', 'light'),
  )
  assert.deepEqual(
    styleClearColor('outdoors', 'dark'),
    styleClearColor('default', 'dark'),
  )
})

test('vehicle profile emphasizes motorways over default', () => {
  const defaultColor = styleFeatureColor(
    'transportation',
    FEATURE,
    'default',
    'light',
  )
  const vehicleColor = styleFeatureColor(
    'transportation',
    FEATURE,
    'vehicle',
    'light',
  )
  assert.notDeepEqual(vehicleColor, defaultColor)
  assert.ok(vehicleColor[0] >= defaultColor[0])
  assert.ok(vehicleColor[1] > defaultColor[1])
})

test('outdoors profile keeps reference basemap colors and changes accents', () => {
  const path = {
    ...FEATURE,
    properties: { class: 'path' },
  }
  const defaultPath = styleFeatureColor(
    'transportation',
    path,
    'default',
    'light',
  )
  const outdoorPath = styleFeatureColor(
    'transportation',
    path,
    'outdoors',
    'light',
  )
  assert.deepEqual(outdoorPath, defaultPath)
  const green = {
    ...FEATURE,
    type: 'polygon' as const,
    properties: { kind: 'park' },
  }
  const defaultGreen = styleFeatureColor('landuse', green, 'default', 'light')
  const outdoorGreen = styleFeatureColor('landuse', green, 'outdoors', 'light')
  assert.deepEqual(outdoorGreen, defaultGreen)
  const line = { ...FEATURE, properties: {} }
  assert.notDeepEqual(
    styleFeatureColor('railway', line, 'outdoors', 'light'),
    styleFeatureColor('railway', line, 'default', 'light'),
  )
})

test('thematic route layers use dedicated colors and transit line metadata', () => {
  const hiking = styleFeatureColor(
    'hiking_routes',
    { ...FEATURE, properties: { route: 'hiking' } },
    'default',
    'light',
  )
  const cycling = styleFeatureColor(
    'cycling_routes',
    { ...FEATURE, properties: { route: 'bicycle' } },
    'default',
    'light',
  )
  const transit = styleFeatureColor(
    'transit',
    { ...FEATURE, properties: { route: 'subway', colour: '#ff0000' } },
    'default',
    'light',
  )

  assert.notDeepEqual(hiking, cycling)
  assert.deepEqual(transit, [1, 0, 0, 0.95])
})

test('terrain polygons use elevation shade instead of the default fill', () => {
  const low = styleFeatureColor(
    'terrain',
    { ...FEATURE, type: 'polygon', properties: { shade: 0 } },
    'default',
    'light',
  )
  const high = styleFeatureColor(
    'terrain',
    { ...FEATURE, type: 'polygon', properties: { shade: 1 } },
    'default',
    'light',
  )

  assert.notDeepEqual(low, high)
})

test('invalid style profile falls back to default', () => {
  assert.equal(normalizeStyleProfile('unknown'), 'default')
  const profiles: MapStyleProfile[] = ['default', 'vehicle', 'outdoors']
  assert.deepEqual(
    profiles.map((value) => normalizeStyleProfile(value)),
    profiles,
  )
})

test('key profile colors follow the Organic Maps reference palette', () => {
  const polygon = {
    ...FEATURE,
    type: 'polygon' as const,
    properties: {},
  }
  const road = { ...FEATURE, properties: { class: 'residential' } }
  const path = { ...FEATURE, properties: { class: 'path' } }
  const motorway = { ...FEATURE, properties: { class: 'motorway' } }
  const primary = { ...FEATURE, properties: { class: 'primary' } }
  const secondary = { ...FEATURE, properties: { class: 'secondary' } }

  assertRgba(styleClearColor('default', 'light'), '#E3E1D2')
  assertRgba(styleClearColor('default', 'dark'), '#000000')
  assertRgba(styleClearColor('vehicle', 'light'), '#E3E1D2')
  assertRgba(styleClearColor('vehicle', 'dark'), '#050505')
  assertRgba(styleClearColor('outdoors', 'light'), '#E3E1D2')
  assertRgba(styleClearColor('outdoors', 'dark'), '#000000')

  assertRgba(styleFeatureColor('water', polygon, 'default', 'light'), '#8BD3E0')
  assertRgba(styleFeatureColor('water', polygon, 'default', 'dark'), '#002222')
  assertRgba(styleFeatureColor('landuse', polygon, 'default', 'light'), '#AABF65')
  assertRgba(styleFeatureColor('landuse', polygon, 'default', 'dark'), '#363D19')
  assertRgba(styleFeatureColor('landuse', polygon, 'vehicle', 'light'), '#C8DBAD')
  assertRgba(styleFeatureColor('landuse', polygon, 'vehicle', 'dark'), '#090F0A')
  assertRgba(styleFeatureColor('building', polygon, 'default', 'light'), '#C9C8BB')
  assertRgba(styleFeatureColor('building', polygon, 'default', 'dark'), '#3B3B3B')
  assertRgba(styleFeatureColor('building', polygon, 'vehicle', 'light'), '#D4D3CA')
  assertRgba(styleFeatureColor('building', polygon, 'vehicle', 'dark'), '#191919')

  assertRgba(
    styleFeatureColor('transportation', road, 'default', 'light'),
    '#F2F2F2',
  )
  assertRgba(
    styleFeatureColor('transportation', road, 'default', 'dark'),
    '#454545',
  )
  assertRgba(
    styleFeatureColor('transportation', road, 'vehicle', 'light'),
    '#FCFCFC',
  )
  assertRgba(
    styleFeatureColor('transportation', road, 'vehicle', 'dark'),
    '#5A5755',
  )
  assertRgba(
    styleFeatureColor('transportation', path, 'default', 'light'),
    '#A05012',
  )
  assertRgba(
    styleFeatureColor('transportation', path, 'default', 'dark'),
    '#944A12',
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'default', 'light'),
    '#FF7326',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'default', 'dark'),
    '#752900',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'light'),
    '#FF8726',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'dark'),
    '#753400',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', secondary, 'default', 'light'),
    '#FFB226',
    0.8,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', secondary, 'default', 'dark'),
    '#754B00',
    0.8,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'vehicle', 'light'),
    '#FF9140',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'vehicle', 'dark'),
    '#7A4A2F',
    0.7,
  )
})

test('landcover and landuse subclasses follow Organic Maps area styling', () => {
  const area = {
    ...FEATURE,
    type: 'polygon' as const,
  }
  const areaWith = (properties: Record<string, string>) => ({
    ...area,
    properties,
  })

  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'grass', subclass: 'garden' }),
      'default',
      'light',
      14,
    ),
    '#AEC26B',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'grass', subclass: 'grass' }),
      'default',
      'light',
      14,
    ),
    '#CFD5A8',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'grass', subclass: 'park' }),
      'default',
      'light',
      14,
    ),
    '#C6CF93',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'wood', subclass: 'forest' }),
      'default',
      'light',
      14,
    ),
    '#AEC26B',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'sand', subclass: 'beach' }),
      'default',
      'light',
      14,
    ),
    '#FCEC7E',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'grass', subclass: 'garden' }),
      'default',
      'dark',
      14,
    ),
    '#141C00',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      areaWith({ class: 'sand', subclass: 'beach' }),
      'default',
      'dark',
      14,
    ),
    '#28281A',
  )

  assertRgba(
    styleFeatureColor(
      'landuse',
      areaWith({ class: 'residential' }),
      'default',
      'light',
      14,
    ),
    '#E3E1D2',
  )
  assertRgba(
    styleFeatureColor(
      'landuse',
      areaWith({ class: 'school' }),
      'default',
      'light',
      15,
    ),
    '#F8E4BA',
  )
  assertRgba(
    styleFeatureColor(
      'landuse',
      areaWith({ class: 'hospital' }),
      'default',
      'light',
      14,
    ),
    '#F8D9D9',
  )
  assertRgba(
    styleFeatureColor(
      'landuse',
      areaWith({ class: 'pitch' }),
      'vehicle',
      'light',
      15,
    ),
    '#D1CDA7',
  )
  assertRgbaAlpha(
    styleFeatureColor(
      'park',
      areaWith({ class: 'protected_area' }),
      'default',
      'light',
      14,
    ),
    '#888C38',
    0.2,
  )
})

test('flowerbed and grassland use Organic Maps vegetation colors', () => {
  const area = {
    ...FEATURE,
    type: 'polygon' as const,
  }
  assertRgba(
    styleFeatureColor(
      'landcover',
      {
        ...area,
        properties: { class: 'grass', subclass: 'flowerbed' },
      },
      'default',
      'light',
      16,
    ),
    '#B3C471',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      {
        ...area,
        properties: { class: 'grass', subclass: 'grassland' },
      },
      'default',
      'light',
      16,
    ),
    '#C1CC89',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      {
        ...area,
        properties: { class: 'grass', subclass: 'grassland' },
      },
      'default',
      'light',
      14,
    ),
    '#CFD5A8',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      {
        ...area,
        properties: { class: 'grass', subclass: 'flowerbed' },
      },
      'default',
      'dark',
      16,
    ),
    '#3D451C',
  )
  assertRgba(
    styleFeatureColor(
      'landcover',
      {
        ...area,
        properties: { class: 'grass', subclass: 'grassland' },
      },
      'default',
      'dark',
      16,
    ),
    '#2A2F14',
  )
})

test('building fill follows the Organic Maps z14 opacity', () => {
  const building = {
    ...FEATURE,
    type: 'polygon' as const,
    properties: {},
  }
  assertRgbaAlpha(
    styleFeatureColor('building', building, 'default', 'light', 14),
    '#C9C8BB',
    0.5,
  )
  assertRgbaAlpha(
    styleFeatureColor('building', building, 'default', 'dark', 16),
    '#3B3B3B',
    0.8,
  )
})

test('aeroway colors follow the Organic Maps aerodrome palette', () => {
  const aeroway = {
    ...FEATURE,
    type: 'polygon' as const,
    properties: {},
  }
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'default', 'light'),
    '#D4BFF2',
  )
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'default', 'dark'),
    '#382D45',
  )
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'vehicle', 'light'),
    '#D8D1E8',
  )
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'vehicle', 'dark'),
    '#1B1821',
  )
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'outdoors', 'light'),
    '#D4BFF2',
  )
  assertRgba(
    styleFeatureColor('aeroway', aeroway, 'outdoors', 'dark'),
    '#382D45',
  )
})

test('road colors and opacity follow Organic Maps zoom transitions', () => {
  const motorway = { ...FEATURE, properties: { class: 'motorway' } }
  const trunk = { ...FEATURE, properties: { class: 'trunk' } }
  const primary = { ...FEATURE, properties: { class: 'primary' } }
  const secondary = { ...FEATURE, properties: { class: 'secondary' } }

  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'default', 'light', 6),
    '#FF7326',
    0.3,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'default', 'light', 9),
    '#FF7326',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', trunk, 'default', 'light', 10),
    '#FF7A26',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', motorway, 'default', 'light', 13),
    '#FF7A26',
    0.85,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'light', 9),
    '#FF8726',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'light', 11),
    '#FF9440',
    0.7,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'light', 13),
    '#FF9440',
    0.85,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'light', 15),
    '#FFA14C',
    1,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', secondary, 'default', 'light', 10),
    '#FFB226',
    0.8,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', secondary, 'default', 'light', 13),
    '#FFBF52',
    0.9,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', secondary, 'default', 'light', 15),
    '#FFBF52',
    1,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'default', 'dark', 15),
    '#753800',
    1,
  )
  assertRgbaAlpha(
    styleFeatureColor('transportation', primary, 'vehicle', 'light', 12),
    '#FFAD57',
    0.7,
  )
})

test('pedestrian and path subclasses keep distinct road colors', () => {
  const lineWith = (subclass: string) => ({
    ...FEATURE,
    properties: { class: 'path', subclass },
  })

  assertRgbaAlpha(
    styleFeatureColor(
      'transportation',
      lineWith('pedestrian'),
      'default',
      'light',
      14,
    ),
    '#F8F8F8',
    0.85,
  )
  assertRgbaAlpha(
    styleFeatureColor(
      'transportation',
      lineWith('cycleway'),
      'default',
      'light',
      14,
    ),
    '#5654FF',
    0.4,
  )
  assertRgbaAlpha(
    styleFeatureColor(
      'transportation',
      lineWith('footway'),
      'default',
      'light',
      15,
    ),
    '#F8F8F8',
    0.75,
  )
  assertRgbaAlpha(
    styleFeatureColor(
      'transportation',
      lineWith('path'),
      'default',
      'light',
      14,
    ),
    '#A05012',
    0.6,
  )
})
