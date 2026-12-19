import test from 'node:test'
import assert from 'node:assert/strict'
import { Camera } from '../src/core/camera.ts'
import { lonLatToWorld } from '../src/core/mercator.ts'
import { planVectorTileCoverage, resolveVectorTileCoverage } from '../src/core/tile-coverage.ts'

const view = { center: [7.41, 43.735] as const, zoom: 12.1, bearing: 38, pitch: 55 }
const screen = { width: 3840, height: 2160 }
const source = { region: 'A', version: 'v1', style: 'light', minZoom: 0, maxZoom: 13 }

test('at 4K a tilted or rotated viewport retains edge coverage within a shared tile budget', () => {
  const west = { ...source, bounds: [0, 0, 7.43, 68] as const }
  const east = { ...source, region: 'B', bounds: [7.43, 0, 45, 68] as const }
  for (const pitch of [0, 45, 65]) {
    const camera = new Camera({ ...view, pitch })
    const plan = planVectorTileCoverage(camera.getView(), screen, [west, east], 128)
    assert.ok(plan.length > 0 && plan.length <= 128)
    assert.deepEqual(new Set(plan.map(r => r.source.region)), new Set(['A', 'B']))
    assert.equal(new Set(plan.map(r => r.key)).size, plan.length)
    for (let x = 0; x <= screen.width; x += 120) {
      for (let y = 0; y <= screen.height; y += 120) {
        const [u, v] = lonLatToWorld(camera.unproject([x, y], screen))
        const covered = plan.some(r => r.coverage.some(c =>
          c.minX <= u && c.maxX >= u && c.minY <= v && c.maxY >= v))
        assert.ok(covered, 'uncovered pixel ' + [pitch, x, y])
      }
    }
  }
})

test('a package near the far edge still loads when its visible area is tiny', () => {
  const v = { ...view, bearing: 0, pitch: 0 }
  const camera = new Camera(v)
  const [lon, lat] = camera.unproject([3800, 60], screen)
  const area = { ...source, bounds: [lon, lat, lon + 0.003, lat + 0.002] as const }
  const rows = planVectorTileCoverage(v, screen, [area], 3)
  assert.ok(rows.length > 0 && rows[0].tile.z === 12)
})

test('a package inside the envelope but outside the rotated screen is not visible', () => {
  const v = { ...view, bearing: 45, pitch: 0 }
  const [lon, lat] = new Camera(v).unproject([2400, 500], { width: 1000, height: 1000 })
  const small = { ...source, bounds: [lon, lat, lon + 0.001, lat + 0.001] as const }
  assert.deepEqual(planVectorTileCoverage(v, { width: 1000, height: 1000 }, [small], 128), [])
  const corner = new Camera({ ...v, bearing: 0 }).unproject([1150, 1150], { width: 1000, height: 1000 })
  const edge = { ...source, bounds: [corner[0], corner[1], corner[0] + 0.001, corner[1] + 0.001] as const }
  assert.deepEqual(planVectorTileCoverage(v, { width: 1000, height: 1000 }, [edge], 128), [])
})

test('during a version or region switch old ready tiles cannot fill unrelated missing content', () => {
  const old = planVectorTileCoverage(view, screen, [source], 128)
  const newer = planVectorTileCoverage(view, screen, [{ ...source, version: 'v2' }], 128)
  const drawing = resolveVectorTileCoverage(newer, old, tile => tile.source.version === 'v1')
  assert.deepEqual(drawing, [])
})
