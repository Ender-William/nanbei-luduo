import assert from 'node:assert/strict'
import test from 'node:test'
import { Camera } from '../src/core/camera.ts'
import { layoutIcons } from '../src/icons/icon-layout.ts'
import { layoutLabels } from '../src/text/label-layout.ts'
import { advanceSymbolOpacity, panSymbols, type SymbolFrame } from '../src/text/symbol-frame.ts'

test('visible road placement and POI icons survive fixed-zoom pans and late tile collisions', () => {
  const view = { center: [7, 43] as const, zoom: 14, bearing: 25, pitch: 0 }
  const viewport = { width: 240, height: 200 }
  const camera = new Camera(view)
  const frame: SymbolFrame = { view, viewport,
    labels: [{ id: 'old-road', text: 'Road', x: 110, y: 95, width: 40, height: 12,
      left: 90, top: 89, path: [{ x: 80, y: 95 }, { x: 140, y: 95 }],
      bounds: { left: 90, top: 89, width: 40, height: 12 }, priority: 2 }],
    icons: [{ id: 'bus', icon: 'transport', x: 210, y: 120, left: 200, top: 110, size: 20, priority: 4 }] }
  advanceSymbolOpacity(frame, 100, true)
  camera.panByPixels(8, -4)
  const retained = panSymbols(frame, camera, viewport)!
  const road = retained.labels[0]
  assert.ok(Math.abs(road.left - 98) < 1e-7)
  assert.ok(Math.abs(road.path![0].y - 91) < 1e-7)
  assert.ok(Math.abs(road.bounds!.left - 98) < 1e-7)
  assert.deepEqual(layoutLabels([{ ...road, id: 'other-road', priority: 0 }], () => 40,
    { viewportWidth: 240, viewportHeight: 200, lineHeight: 12, retained: retained.labels }), [road])
  const bus = retained.icons[0]
  assert.ok(Math.abs(bus.x - 218) < 1e-7)
  assert.deepEqual(layoutIcons([{ ...bus, id: 'new-poi', priority: 0 }],
    { viewportWidth: 240, viewportHeight: 200, retained: retained.icons }), [bus])
  assert.equal(advanceSymbolOpacity(retained, 180, true), true)
  assert.equal(bus.opacity, 0.5)
  assert.equal(advanceSymbolOpacity(retained, 270, true), false)
  camera.panByPixels(300, 0)
  assert.deepEqual(panSymbols(frame, camera, viewport), { icons: [], labels: [] })
  camera.zoomBy(1)
  assert.equal(panSymbols(frame, camera, viewport), null)
})
