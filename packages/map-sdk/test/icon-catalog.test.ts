import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  collectIconCandidates,
  iconFor,
} from '../src/icons/icon-catalog.ts'
import {
  layoutIcons,
  visibleIconLimit,
} from '../src/icons/icon-layout.ts'
import type { VectorTileLayer } from '../src/core/vector-tile.ts'

test('POI classes map to local icons', () => {
  assert.equal(iconFor({ class: 'hospital' }), 'hospital')
  assert.equal(iconFor({ class: 'restaurant' }), 'eat')
  assert.equal(iconFor({ class: 'bus', subclass: 'bus_stop' }), 'transport')
  assert.equal(iconFor({ class: 'shop', subclass: 'gift' }), 'shopping')
  assert.equal(iconFor({ class: 'grocery', subclass: 'supermarket' }), 'shopping')
  assert.equal(iconFor({ class: 'bakery', subclass: 'bakery' }), 'shopping')
  assert.equal(
    iconFor({ class: 'ferry_terminal', subclass: 'ferry_terminal' }),
    'transport',
  )
  assert.equal(iconFor({ class: 'aerodrome' }), 'aerodrome')
  assert.equal(iconFor({ class: 'airport' }), 'aerodrome')
  assert.equal(iconFor({ class: 'bollard' }), null)
})

test('icons only start at zoom fourteen and only from poi layer', () => {
  const layers: VectorTileLayer[] = [{
    name: 'poi',
    extent: 4096,
    features: [
      {
        id: 1,
        type: 'point',
        properties: { class: 'hospital', rank: 1 },
        geometry: [[[1024, 1024]]],
      },
      {
        id: 2,
        type: 'point',
        properties: { class: 'bollard', rank: 1 },
        geometry: [[[1024, 1024]]],
      },
    ],
  }, {
    name: 'place',
    extent: 4096,
    features: [{
      id: 3,
      type: 'point',
      properties: { class: 'hospital' },
      geometry: [[[1024, 1024]]],
    }],
  }]
  const project = (point: readonly [number, number]) => ({
    x: point[0], y: point[1],
  })
  assert.equal(collectIconCandidates(layers, project, 13).length, 0)
  const icons = collectIconCandidates(layers, project, 14)
  assert.equal(icons.length, 1)
  assert.equal(icons[0].icon, 'hospital')
})

test('POI icons follow Organic Maps source-category zoom gates', () => {
  const cases = [
    { name: 'railway station', properties: { class: 'railway', subclass: 'station' }, minZoom: 12 },
    { name: 'railway halt', properties: { class: 'railway', subclass: 'halt' }, minZoom: 13 },
    { name: 'tram stop', properties: { class: 'railway', subclass: 'tram_stop' }, minZoom: 14 },
    { name: 'museum', properties: { class: 'museum', subclass: 'museum' }, minZoom: 13 },
    { name: 'hospital', properties: { class: 'hospital', subclass: 'hospital' }, minZoom: 14 },
    { name: 'fuel', properties: { class: 'fuel', subclass: 'fuel' }, minZoom: 14 },
    { name: 'charging station', properties: { class: 'fuel', subclass: 'charging_station' }, minZoom: 14 },
    { name: 'shopping mall', properties: { class: 'shop', subclass: 'mall' }, minZoom: 14 },
    { name: 'cafe', properties: { class: 'cafe', subclass: 'cafe' }, minZoom: 15 },
    { name: 'parking', properties: { class: 'parking', subclass: 'parking' }, minZoom: 16 },
    { name: 'hotel', properties: { class: 'lodging', subclass: 'hotel' }, minZoom: 16 },
    { name: 'bank', properties: { class: 'bank', subclass: 'bank' }, minZoom: 16 },
    { name: 'shop', properties: { class: 'shop', subclass: 'convenience' }, minZoom: 16 },
    { name: 'bus stop', properties: { class: 'bus', subclass: 'bus_stop' }, minZoom: 16 },
    { name: 'drinking water', properties: { class: 'drinking_water', subclass: 'drinking_water' }, minZoom: 16 },
    { name: 'post office', properties: { class: 'post', subclass: 'post_office' }, minZoom: 17 },
    { name: 'police', properties: { class: 'police', subclass: 'police' }, minZoom: 17 },
    { name: 'ATM', properties: { class: 'atm', subclass: 'atm' }, minZoom: 18 },
    { name: 'toilets', properties: { class: 'toilets', subclass: 'toilets' }, minZoom: 18 },
  ]
  for (const row of cases) {
    const layers: VectorTileLayer[] = [{
      name: 'poi',
      extent: 4096,
      features: [{
        id: 1,
        type: 'point',
        properties: row.properties,
        geometry: [[[1024, 1024]]],
      }],
    }]
    const at = (zoom: number) => collectIconCandidates(
      layers,
      (point) => ({ x: point[0], y: point[1] }),
      zoom,
    ).map((icon) => icon.icon)
    assert.deepEqual(at(row.minZoom - 1), [], `${row.name} 过早出现`)
    assert.equal(at(row.minZoom).length, 1, `${row.name} 未在 z${row.minZoom} 出现`)
  }
})

test('icon layout respects collisions, obstacles and max count', () => {
  const candidates = [
    { id: 'a', icon: 'hospital' as const, x: 40, y: 40, priority: 1 },
    { id: 'b', icon: 'eat' as const, x: 42, y: 40, priority: 2 },
    { id: 'c', icon: 'parking' as const, x: 200, y: 40, priority: 3 },
    { id: 'd', icon: 'bank' as const, x: 300, y: 40, priority: 4 },
  ]
  const placed = layoutIcons(candidates, {
    viewportWidth: 400,
    viewportHeight: 200,
    size: 20,
    maxIcons: 2,
    obstacles: [{ left: 290, top: 20, width: 30, height: 40 }],
  })
  assert.deepEqual(placed.map((icon) => icon.id), ['a', 'c'])
})

test('low-zoom restaurants honor the Organic Maps minimum distance', () => {
  const candidates = [
    {
      id: 'a',
      icon: 'eat' as const,
      x: 40,
      y: 40,
      priority: 1,
      minDistance: 28,
    },
    {
      id: 'b',
      icon: 'eat' as const,
      x: 66,
      y: 40,
      priority: 2,
      minDistance: 28,
    },
    {
      id: 'c',
      icon: 'eat' as const,
      x: 68,
      y: 40,
      priority: 3,
      minDistance: 28,
    },
  ]
  const close = layoutIcons(candidates.slice(0, 2), {
    viewportWidth: 200,
    viewportHeight: 100,
    size: 20,
  })
  const spaced = layoutIcons(candidates, {
    viewportWidth: 200,
    viewportHeight: 100,
    size: 20,
  })
  assert.deepEqual(close.map((icon) => icon.id), ['a'])
  assert.deepEqual(spaced.map((icon) => icon.id), ['a', 'c'])
})

test('low-zoom icon density keeps fewer symbols than the full layer', () => {
  assert.equal(visibleIconLimit(15), 48)
  assert.equal(visibleIconLimit(16), 80)
})

test('icon priority sorts by rank before category', () => {
  const icons = collectIconCandidates([{
    name: 'poi',
    extent: 4096,
    features: [
      {
        id: 1,
        type: 'point',
        properties: { class: 'attraction', rank: 1 },
        geometry: [[[10, 10]]],
      },
      {
        id: 2,
        type: 'point',
        properties: { class: 'hospital', rank: 3 },
        geometry: [[[20, 20]]],
      },
    ],
  }], (point) => ({ x: point[0], y: point[1] }), 14)
  const placed = layoutIcons(icons, {
    viewportWidth: 200,
    viewportHeight: 200,
  })
  assert.equal(placed[0].icon, 'tourism')
})

test('aerodrome polygons render from zoom ten without racing POI icons', () => {
  const layers: VectorTileLayer[] = [{
    name: 'aeroway',
    extent: 4096,
    features: [{
      id: 1,
      type: 'polygon',
      properties: { class: 'aerodrome' },
      geometry: [[[100, 100], [300, 100], [300, 300], [100, 300]]],
    }, {
      id: 2,
      type: 'line',
      properties: { class: 'runway' },
      geometry: [[[120, 200], [280, 200]]],
    }],
  }, {
    name: 'poi',
    extent: 4096,
    features: [{
      id: 3,
      type: 'point',
      properties: { class: 'hospital' },
      geometry: [[[200, 200]]],
    }],
  }]
  const project = (point: readonly [number, number]) => ({
    x: point[0],
    y: point[1],
  })
  assert.equal(collectIconCandidates(layers, project, 9).length, 0)
  const polygonZoom = collectIconCandidates(layers, project, 10)
  assert.deepEqual(polygonZoom.map((icon) => icon.icon), ['aerodrome'])
  assert.deepEqual(
    { x: polygonZoom[0].x, y: polygonZoom[0].y },
    { x: 200, y: 200 },
  )
  assert.deepEqual(
    collectIconCandidates(layers, project, 13).map((icon) => icon.icon),
    ['aerodrome'],
  )
  assert.deepEqual(
    collectIconCandidates(layers, project, 14).map((icon) => icon.icon),
    ['aerodrome', 'hospital'],
  )
})

test('aerodrome label points provide the low-zoom airport icon source', () => {
  const layers: VectorTileLayer[] = [{
    name: 'aerodrome_label',
    extent: 4096,
    features: [{
      id: 10,
      type: 'point',
      properties: {
        class: 'international',
        name: 'Nice Côte d\'Azur Airport',
        iata: 'NCE',
        icao: 'LFMN',
      },
      geometry: [[[2048, 2048]]],
    }],
  }]
  const icons = collectIconCandidates(
    layers,
    (point) => ({ x: point[0], y: point[1] }),
    8,
  )
  assert.equal(icons.length, 1)
  assert.equal(icons[0].icon, 'aerodrome')
  assert.equal(icons[0].priority, -20)
})
