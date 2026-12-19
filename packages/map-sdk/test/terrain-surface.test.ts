import assert from 'node:assert/strict'
import test from 'node:test'
import { Camera, viewportBounds, type ViewState } from '../src/core/camera.ts'
import { lonLatToWorld } from '../src/core/mercator.ts'
import { tileScreenTransform } from '../src/webgl2/vector-map.ts'
import { ElevationField, elevationGrid, planTerrainTiles } from '../src/core/terrain-field.ts'
import { buildTerrainSurface, surfaceY, flatY } from '../src/core/terrain-surface.ts'

const view: ViewState = { center: [7.42, 43.73], zoom: 15.3, bearing: 29, pitch: 60 }
const screen = { width: 800, height: 540 }
const source = { region: 'MC', version: 'demo', style: 'day', minZoom: 0, maxZoom: 15,
  terrain: { format: 'float32' as const, minZoom: 8, maxZoom: 12, tilePath: '' } }
const near = (a: number, b: number, tolerance = 1e-6) =>
  assert.ok(Math.abs(a - b) < tolerance, a + ' != ' + b)

test('tilt applies to camera, inverse, pan, tile transform and the four coverage corners', () => {
  const camera = new Camera(view)
  const [x, y] = camera.project([7.424, 43.729], screen)
  const flat = new Camera({ ...view, pitch: 0 }).project([7.424, 43.729], screen)
  near(x, flat[0])
  near(y - 270, (flat[1] - 270) / 2)
  const t = tileScreenTransform({ z: 0, x: 0, y: 0 }, view, screen)
  const [u, v] = lonLatToWorld([7.424, 43.729])
  near(x, (t.a * u + t.b * v) * 4096 + t.c)
  near(y, (t.d * u + t.e * v) * 4096 + t.f)
  const bounds = viewportBounds(view, screen)
  const corners = [[0, 0], [800, 0], [800, 540], [0, 540]] as const
  const pts = corners.map(p => lonLatToWorld(camera.unproject(p, screen)))
  near(Math.min(...pts.map(p => p[1])), bounds.minY, 1e-11)
  near(Math.max(...pts.map(p => p[0])), bounds.maxX, 1e-11)
  camera.panByPixels(17, -42)
  const shifted = camera.project([7.424, 43.729], screen)
  near(shifted[0], x + 17)
  near(shifted[1], y - 42)
})

test('no DEM in plan view, independently overzoom terrain and separate versions', () => {
  const plan = (zoom: number, pitch: number, version = 'demo') =>
    planTerrainTiles({ ...view, pitch, zoom }, screen, [{ ...source, version }], 64)
  assert.deepEqual(plan(12, 0), [])
  assert.deepEqual(plan(7, 45), [])
  const rows = plan(16, 45)
  assert.ok(rows.length > 0 && rows.every(r => r.tile.z === 12 && r.key.endsWith(':terrain')))
  assert.notEqual(rows[0].key, plan(16, 45, 'new')[0].key)
})

test('bilinear terrain sampling is clipped to package ownership and validates bounded grids', () => {
  const rows = planTerrainTiles(view, screen, [source], 64)
  const row = rows[0]
  const count = 2 ** row.tile.z
  const x = row.tile.x / count, y = row.tile.y / count
  const limited = { ...row, coverage: [{ minX: x, minY: y, maxX: x + 0.6 / count, maxY: y + 1 / count }] }
  const data = elevationGrid(new Float32Array([0, 20, 40, 60]))
  const field = new ElevationField([limited], new Map([[row.key, data]]))
  near(field.sample(x + 0.5 / count, y + 0.5 / count)!, 30)
  assert.equal(field.sample(x + 0.8 / count, y + 0.2 / count), null)
  assert.equal(new ElevationField([], new Map()).sample(x, y), null)
  for (const values of [[0], [0, 1, 2], [NaN, 0, 1, 2], [Infinity, 0, 2, 3]]) {
    assert.throws(() => elevationGrid(new Float32Array(values)))
  }
  assert.throws(() => elevationGrid(new Float32Array(1026 ** 2)))
  const big = new Float32Array(513 ** 2)
  big[big.length - 1] = 432
  const grid = elevationGrid(big)
  assert.ok(grid.length <= 65 ** 2)
  assert.equal(grid[grid.length - 1], 432)
})

test('relief mesh is shared across all tiles, invertible and bounded even at cliffs', () => {
  const cx = lonLatToWorld(view.center)[0]
  const surface = buildTerrainSurface(view, screen, x => x < cx - 0.00001 ? 5000 : 50)
  assert.ok(surface)
  assert.ok(surfaceY(surface, 100, 270) < 270)
  near(surfaceY(surface, 400, 270), 270, 0.001)
  for (const x of [0, 12.2, 100, 307.1, 771, 800]) {
    near(surfaceY(surface, x, 0), 0)
    near(surfaceY(surface, x, 540), 540)
    let last = -1
    for (let y = 0; y <= 540; y += 3) {
      const projected = surfaceY(surface, x, y)
      assert.ok(projected > last)
      near(flatY(surface, x, projected), y, 0.001)
      last = projected
    }
  }
  const big = buildTerrainSurface(view, { width: 8192, height: 8192 }, () => 100)!
  assert.ok(big.vertices.length / 4 <= 65535)
  assert.equal(big.indices.length, big.rows * big.cols * 6)
  assert.ok(big.vertices.every(Number.isFinite))
})

test('level ground is neutral, missing elevation falls back to base and offscreen points stay outside', () => {
  assert.equal(buildTerrainSurface(view, screen, () => null), null)
  assert.equal(buildTerrainSurface({ ...view, pitch: 0 }, screen, () => 42), null)
  const surface = buildTerrainSurface(view, screen, () => -12)!
  assert.ok(surface)
  for (let i = 0; i < surface.vertices.length; i += 4) {
    near(surface.vertices[i + 1], surface.vertices[i + 2])
    near(surface.vertices[i + 3], 1)
  }
  near(surfaceY(surface, 100, -12), -12)
  near(flatY(surface, 100, 602), 602)
})
