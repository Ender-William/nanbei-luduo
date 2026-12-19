import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  collectLabelCandidates,
  collectLineLabelCandidates,
  minZoomFor,
  pickLabelName,
} from '../src/text/label-candidates.ts'
import type { VectorTileLayer } from '../src/core/vector-tile.ts'

test('Chinese name wins over the generic name', () => {
  assert.equal(pickLabelName({
    name: 'Monaco',
    'name:zh': '摩纳哥',
    name_en: 'Monaco',
  }), '摩纳哥')
})

test('numeric-only and overlong names are rejected', () => {
  assert.equal(pickLabelName({ name: '12345' }), null)
  assert.equal(pickLabelName({ name: 'x'.repeat(49) }), null)
})

test('bilingual slash names keep the primary segment', () => {
  assert.equal(pickLabelName({ 'name:zh': '摩纳哥/摩纳哥' }), '摩纳哥')
  assert.equal(pickLabelName({ 'name:zh': '摩纳哥/Monaco' }), '摩纳哥')
})

test('zoom gates follow the place class and POI layer', () => {
  assert.equal(minZoomFor({ class: 'town' }, 'place'), 9)
  assert.equal(minZoomFor({ class: 'suburb' }, 'place'), 10)
  assert.equal(minZoomFor({ class: 'village' }, 'place'), 11)
  assert.equal(minZoomFor({ class: 'hamlet' }, 'place'), 13)
  assert.equal(minZoomFor({ class: 'hospital' }, 'poi'), 15)
  assert.equal(minZoomFor({ capital: 2, class: 'town' }, 'place'), 6)
})

test('only visible point features become candidates', () => {
  const layers: VectorTileLayer[] = [{
    name: 'place',
    extent: 4096,
    features: [
      {
        id: 1,
        type: 'point',
        properties: { name: 'Monaco', class: 'town', rank: 11 },
        geometry: [[[2048, 2048]]],
      },
      {
        id: 2,
        type: 'line',
        properties: { name: '不是点' },
        geometry: [[[0, 0], [10, 10]]],
      },
      {
        id: 3,
        type: 'point',
        properties: { name: 'Monte-Carlo', class: 'suburb', rank: 11 },
        geometry: [[[1024, 1024]]],
      },
    ],
  }, {
    name: 'water',
    extent: 4096,
    features: [{
      id: 4,
      type: 'point',
      properties: { name: '海' },
      geometry: [[[0, 0]]],
    }],
  }]
  const project = (point: readonly [number, number]) => ({
    x: point[0] / 10,
    y: point[1] / 10,
  })
  const labels = collectLabelCandidates(layers, project, 12)
  assert.deepEqual(labels.map((label) => label.text), [
    'Monaco',
    'Monte-Carlo',
  ])
  assert.ok(labels[0].priority < labels[1].priority)
  assert.deepEqual(
    { x: labels[0].x, y: labels[0].y },
    { x: 204.8, y: 204.8 },
  )
})

test('suburb labels stay hidden below zoom ten', () => {
  const layers: VectorTileLayer[] = [{
    name: 'place',
    extent: 4096,
    features: [{
      id: 3,
      type: 'point',
      properties: { name: 'La Rousse', class: 'suburb' },
      geometry: [[[1024, 1024]]],
    }],
  }]
  const labels = collectLabelCandidates(
    layers,
    (point) => ({ x: point[0], y: point[1] }),
    9,
  )
  assert.equal(labels.length, 0)
})

test('place label scales follow the Organic Maps type and zoom table', () => {
  const layers: VectorTileLayer[] = [{
    name: 'place',
    extent: 4096,
    features: [
      {
        id: 1,
        type: 'point',
        properties: { name: 'Monaco', class: 'town', capital: 1 },
        geometry: [[[100, 100]]],
      },
      {
        id: 2,
        type: 'point',
        properties: { name: 'Nice', class: 'city' },
        geometry: [[[200, 100]]],
      },
      {
        id: 3,
        type: 'point',
        properties: { name: 'Menton', class: 'town' },
        geometry: [[[300, 100]]],
      },
      {
        id: 4,
        type: 'point',
        properties: { name: 'France', class: 'country' },
        geometry: [[[400, 100]]],
      },
      {
        id: 5,
        type: 'point',
        properties: { name: 'Provence', class: 'state' },
        geometry: [[[500, 100]]],
      },
    ],
  }]
  const labels = collectLabelCandidates(
    layers,
    (point) => ({ x: point[0], y: point[1] }),
    9,
  )
  const scales = Object.fromEntries(
    labels.map((label) => [label.text, label.scale ?? 1]),
  )
  assert.ok(Math.abs(scales.Monaco - 13 / 13) < 1e-9)
  assert.ok(Math.abs(scales.Nice - 11 / 13) < 1e-9)
  assert.ok(Math.abs(scales.Menton - 10 / 13) < 1e-9)
  assert.ok(Math.abs(scales.France - 21 / 13) < 1e-9)
  assert.ok(Math.abs(scales.Provence - 12 / 13) < 1e-9)
  assert.equal(
    labels.find((label) => label.text === 'France')?.tone,
    'country',
  )
  assert.equal(
    labels.find((label) => label.text === 'Provence')?.tone,
    'country',
  )
  assert.equal(
    labels.find((label) => label.text === 'Nice')?.tone,
    'city',
  )
  assert.equal(
    labels.find((label) => label.text === 'Menton')?.tone,
    'city',
  )

  const zoomed = collectLabelCandidates(
    layers,
    (point) => ({ x: point[0], y: point[1] }),
    13,
  )
  const zoomedScales = Object.fromEntries(
    zoomed.map((label) => [label.text, label.scale ?? 1]),
  )
  assert.ok(Math.abs(zoomedScales.Monaco - 14 / 13) < 1e-9)
  assert.ok(Math.abs(zoomedScales.Nice - 14 / 13) < 1e-9)
  assert.ok(Math.abs(zoomedScales.Menton - 14 / 13) < 1e-9)
})

test('road names use the longest visible segment midpoint', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [{
      id: 9,
      type: 'line',
      properties: { name: 'Boulevard Test', class: 'primary' },
      geometry: [[[0, 1000], [4096, 1000]]],
    }],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 800, height: 600 },
  )
  assert.equal(labels.length, 1)
  assert.equal(labels[0].text, 'Boulevard Test')
  assert.equal(labels[0].x, 208.8)
  assert.equal(labels[0].y, 100)
  assert.equal(labels[0].tone, 'road')
  assert.equal(labels[0].placement, 'center')
  assert.ok(labels[0].priority >= 5000)
})

test('road names follow a smooth multi-segment path', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [{
      id: 91,
      type: 'line',
      properties: { name: 'Curved Road', class: 'primary' },
      geometry: [[[0, 1000], [2000, 1000], [3000, 1200]]],
    }],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 800, height: 600 },
  )
  assert.equal(labels.length, 1)
  assert.equal(labels[0].path?.length, 3)
  assert.ok(Math.abs(labels[0].x - 155) < 0.01)
  assert.equal(labels[0].y, 100)
  assert.equal(labels[0].rotation, 0)
})

test('road paths stop before sharp turns', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [{
      id: 92,
      type: 'line',
      properties: { name: 'Hairpin', class: 'secondary' },
      geometry: [[
        [0, 1000],
        [1500, 1000],
        [1500, 1010],
        [0, 1010],
      ]],
    }],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 300, height: 200 },
  )
  assert.equal(labels.length, 1)
  assert.equal(labels[0].path?.length, 2)
  assert.ok(Math.abs(labels[0].x - 79) < 1e-9)
  assert.equal(labels[0].y, 100)
})

test('right-to-left road geometry is oriented for readable text', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [{
      id: 93,
      type: 'line',
      properties: { name: 'Readable Road', class: 'primary' },
      geometry: [[[2000, 1000], [0, 1000]]],
    }],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 400, height: 300 },
  )
  assert.equal(labels.length, 1)
  assert.deepEqual(labels[0].path, [
    { x: 8, y: 100 },
    { x: 200, y: 100 },
  ])
  assert.equal(labels[0].x, 104)
})

test('POI labels carry the POI tone independently from place labels', () => {
  const layers: VectorTileLayer[] = [{
    name: 'poi',
    extent: 4096,
    features: [{
      id: 30,
      type: 'point',
      properties: { name: 'Museum', class: 'tourism' },
      geometry: [[[100, 100]]],
    }],
  }]
  const labels = collectLabelCandidates(
    layers,
    (point) => ({ x: point[0], y: point[1] }),
    15,
  )
  assert.equal(labels[0].tone, 'poi')
  assert.ok(Math.abs((labels[0].scale ?? 1) - 10 / 13) < 1e-9)
})

test('low-zoom POI names keep only high-priority ranks', () => {
  const layers: VectorTileLayer[] = [{
    name: 'poi',
    extent: 4096,
    features: [
      {
        id: 31,
        type: 'point',
        properties: { name: 'Museum', class: 'tourism', rank: 1 },
        geometry: [[[100, 100]]],
      },
      {
        id: 32,
        type: 'point',
        properties: { name: 'Bus Stop', class: 'bus', rank: 3 },
        geometry: [[[200, 100]]],
      },
    ],
  }]
  const project = (point: readonly [number, number]) => ({
    x: point[0],
    y: point[1],
  })

  assert.deepEqual(
    collectLabelCandidates(layers, project, 15)
      .map((label) => label.text),
    ['Museum'],
  )
  assert.deepEqual(
    collectLabelCandidates(layers, project, 16)
      .map((label) => label.text),
    ['Museum', 'Bus Stop'],
  )
})

test('road labels follow the segment direction and stay upright', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [{
      id: 10,
      type: 'line',
      properties: { name: 'Diagonal Road', class: 'primary' },
      geometry: [[[0, 1000], [1000, 0]]],
    }],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 200, height: 200 },
  )
  assert.equal(labels.length, 1)
  assert.ok(Math.abs((labels[0].rotation ?? 0) + 45) < 1e-9)
})

test('road labels use Organic Maps class-specific font sizes', () => {
  const classes = [
    'motorway',
    'primary',
    'secondary',
    'residential',
    'footway',
  ]
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: classes.map((className, index) => ({
      id: index + 1,
      type: 'line' as const,
      properties: {
        name: className,
        class: className === 'footway' ? 'path' : className,
        subclass: className === 'footway' ? 'footway' : className,
      },
      geometry: [[[0, 500 + index * 100], [4096, 500 + index * 100]]],
    })),
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    15,
    { width: 800, height: 800 },
  )
  const scales = Object.fromEntries(
    labels.map((label) => [label.text, label.scale ?? 1]),
  )
  assert.ok(Math.abs(scales.motorway - 14 / 13) < 1e-9)
  assert.ok(Math.abs(scales.primary - 13 / 13) < 1e-9)
  assert.ok(Math.abs(scales.secondary - 11 / 13) < 1e-9)
  assert.ok(Math.abs(scales.residential - 10 / 13) < 1e-9)
  assert.ok(Math.abs(scales.footway - 8 / 13) < 1e-9)
})

test('road labels use Organic Maps class and zoom color tones', () => {
  const cases: Array<[string, string, number, string]> = [
    ['motorway', 'motorway', 14, 'road-major'],
    ['primary', 'primary', 14, 'road'],
    ['secondary', 'secondary', 14, 'road'],
    ['residential', 'residential', 14, 'road'],
    ['living_street', 'living_street', 14, 'road-minor'],
    ['footway', 'footway', 15, 'road-minor'],
    ['secondary', 'secondary', 13, 'road-minor'],
  ]
  for (const [name, className, zoom, expectedTone] of cases) {
    const layer: VectorTileLayer = {
      name: 'transportation_name',
      extent: 4096,
      features: [{
        id: 1,
        type: 'line',
        properties: { name, class: className },
        geometry: [[[0, 500], [4096, 500]]],
      }],
    }
    const labels = collectLineLabelCandidates(
      [layer],
      (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
      zoom,
      { width: 800, height: 800 },
    )
    assert.equal(labels[0]?.tone, expectedTone, `${className}@z${zoom}`)
  }
})

test('road labels obey the MapCSS text zoom gates', () => {
  const labelAt = (className: string, zoom: number) => {
    const layers: VectorTileLayer[] = [{
      name: 'transportation_name',
      extent: 4096,
      features: [{
        id: 1,
        type: 'line',
        properties: { name: className, class: className },
        geometry: [[[0, 500], [4096, 500]]],
      }],
    }]
    return collectLineLabelCandidates(
      layers,
      (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
      zoom,
      { width: 800, height: 800 },
    )[0]
  }

  assert.equal(labelAt('motorway', 9), undefined)
  assert.ok(Math.abs((labelAt('motorway', 10)?.scale ?? 1) - 11 / 13) < 1e-9)
  assert.ok(Math.abs((labelAt('motorway', 12)?.scale ?? 1) - 12 / 13) < 1e-9)
  assert.equal(labelAt('primary', 9), undefined)
  assert.ok(Math.abs((labelAt('primary', 10)?.scale ?? 1) - 10 / 13) < 1e-9)
  assert.equal(labelAt('path', 14), undefined)
  assert.ok(Math.abs((labelAt('path', 15)?.scale ?? 1) - 8 / 13) < 1e-9)
  assert.equal(labelAt('secondary_link', 15), undefined)
  assert.ok(
    Math.abs((labelAt('secondary_link', 16)?.scale ?? 1) - 12 / 13) < 1e-9,
  )
  assert.equal(labelAt('tertiary_link', 17), undefined)
  assert.ok(
    Math.abs((labelAt('tertiary_link', 18)?.scale ?? 1) - 12 / 13) < 1e-9,
  )
})

test('minor paths do not add road labels at zoom fourteen', () => {
  const layers: VectorTileLayer[] = [{
    name: 'transportation_name',
    extent: 4096,
    features: [
      {
        id: 1,
        type: 'line',
        properties: { name: 'Footpath', class: 'footway' },
        geometry: [[[0, 1000], [4096, 1000]]],
      },
      {
        id: 2,
        type: 'line',
        properties: { name: '无名' },
        geometry: [[[0, 1000], [4096, 1000]]],
      },
    ],
  }]
  const labels = collectLineLabelCandidates(
    layers,
    (point) => ({ x: point[0] / 10, y: point[1] / 10 }),
    14,
    { width: 800, height: 600 },
  )
  assert.equal(labels.length, 0)
})
