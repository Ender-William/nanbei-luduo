import assert from 'node:assert/strict'
import test from 'node:test'
import { Camera } from '../src/core/camera.ts'

const base = { center: [7.42, 43.73] as const, zoom: 12, pitch: 48, bearing: 37 }
const size = { width: 880, height: 560 }
const close = (x: number, y: number) => assert.ok(Math.abs(x - y) < 0.0001, x + ' != ' + y)

test('pointer wheel and two-finger zoom retain a projected geographic anchor with pitch and rotation', () => {
  const camera = new Camera(base)
  const from = [180, 440] as const, to = [245, 375] as const
  const anchor = camera.unproject(from, size)
  camera.zoomAt(0.71, from, size)
  const wheel = camera.project(anchor, size)
  close(wheel[0], from[0])
  close(wheel[1], from[1])
  camera.zoomAt(1.2, from, size, to)
  const pinch = camera.project(anchor, size)
  close(pinch[0], to[0])
  close(pinch[1], to[1])
  camera.zoomAt(40, to, size)
  const overzoom = camera.project(anchor, size)
  close(overzoom[0], to[0])
  close(overzoom[1], to[1])
  assert.equal(camera.getView().zoom, 22)
})

test('fitBounds uses projected corners, reserves asymmetric padding and preserves orientation', () => {
  const camera = new Camera(base)
  const bounds = [6.9, 43.48, 8, 43.95] as const
  const padding = { left: 180, right: 30, top: 36, bottom: 46 }
  camera.fitBounds(bounds, size, { padding })
  for (const lon of [bounds[0], bounds[2]]) {
    for (const lat of [bounds[1], bounds[3]]) {
      const [x, y] = camera.project([lon, lat], size)
      assert.ok(x >= 179.99 && x <= 850.01 && y >= 35.99 && y <= 514.01)
    }
  }
  assert.equal(camera.getView().bearing, base.bearing)
  assert.equal(camera.getView().pitch, base.pitch)
  camera.fitBounds([7.5, 43.72, 7.5, 43.72], size, { maxZoom: 15.5 })
  assert.equal(camera.getView().zoom, 15.5)
  close(camera.getView().center[1], 43.72)
})

test('view rejects nonfinite and invalid inputs before modifying the last good frame', () => {
  const camera = new Camera(base)
  const original = camera.getView()
  for (const patch of [{ zoom: NaN }, { bearing: Infinity }, { pitch: NaN }, { center: [0, NaN] as const }]) {
    assert.throws(() => camera.setView(patch))
  }
  assert.throws(() => camera.panByPixels(NaN, 1))
  assert.throws(() => camera.zoomAt(1, [1, Infinity], size))
  assert.throws(() => camera.fitBounds([5, 50, 10, 45], size))
  assert.throws(() => camera.fitBounds([-80, 10, 30, 40], size, { padding: 380 }))
  assert.throws(() => camera.fitBounds([-80, 10, 30, 40], size, { maxZoom: NaN }))
  assert.deepEqual(camera.getView(), original)
})

test('fitting a region ending at 180 degrees keeps its eastern edge inside the view', () => {
  const camera = new Camera({ ...base, bearing: 0, pitch: 0 })
  camera.fitBounds([178, -0.1, 180, 0.1], size, { padding: 40 })
  close(camera.getView().center[0], 179)
  close(camera.project([178, 0], size)[0], 40)
  close(camera.project([180, 0], size)[0], 840)
})
