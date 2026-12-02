import assert from 'node:assert/strict'
import test from 'node:test'

import { Camera } from '../src/core/camera.ts'

const VIEWPORT = { width: 800, height: 600 }

test('camera projects its center to the viewport center', () => {
  const camera = new Camera({
    center: [116.4074, 39.9042],
    zoom: 8,
    bearing: 0,
    pitch: 0,
  })

  assert.deepEqual(camera.project([116.4074, 39.9042], VIEWPORT), [400, 300])
})

test('camera screen projection round-trips a point', () => {
  const camera = new Camera({
    center: [116.4074, 39.9042],
    zoom: 8,
    bearing: 0,
    pitch: 0,
  })

  const screen = camera.project([116.4074, 39.9042], VIEWPORT)
  const [lon, lat] = camera.unproject(screen, VIEWPORT)

  assert.ok(Math.abs(lon - 116.4074) < 1e-9)
  assert.ok(Math.abs(lat - 39.9042) < 1e-9)
})

test('camera clamps zoom and latitude while preserving bearing and pitch', () => {
  const camera = new Camera({
    center: [0, 0],
    zoom: 8,
    bearing: 15,
    pitch: 20,
  })

  camera.setView({ center: [0, 90], zoom: 99 })

  assert.equal(camera.getView().zoom, 22)
  assert.ok(camera.getView().center[1] < 90)
  assert.equal(camera.getView().bearing, 15)
  assert.equal(camera.getView().pitch, 20)
})

test('camera panning changes center without changing zoom', () => {
  const camera = new Camera({
    center: [116.4074, 39.9042],
    zoom: 8,
    bearing: 0,
    pitch: 0,
  })

  camera.panByPixels(80, 0)

  assert.notEqual(camera.getView().center[0], 116.4074)
  assert.equal(camera.getView().zoom, 8)
})
