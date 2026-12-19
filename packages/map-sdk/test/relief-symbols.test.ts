import assert from 'node:assert/strict'
import test from 'node:test'
import { ElevationField, planTerrainTiles } from '../src/core/terrain-field.ts'
import { lonLatToWorld } from '../src/core/mercator.ts'
import { buildTerrainSurface, surfaceY } from '../src/core/terrain-surface.ts'
import * as relief from '../src/text/drape-symbols.ts'

const view = { center: [7.42, 43.73] as const, zoom: 14, bearing: 0, pitch: 60 }
const screen = { width: 800, height: 540 }
const [, centerY] = lonLatToWorld(view.center)
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.001, a + ' != ' + b)

test('the view center stays pinned on a sharp rise starting at the center of the viewport', () => {
  const surface = buildTerrainSurface(view, screen, (_, y) => y < centerY ? 0 : 3500)!
  near(surfaceY(surface, 400, 270), 270)
  for (let y = 0; y < 540; y++) assert.ok(surfaceY(surface, 400, y + 1) > surfaceY(surface, 400, y))
})

test('the very last DEM corner has a valid sample without any loaded neighbours', () => {
  const source = { region: 'MC', version: 'v1', style: 'day', minZoom: 0, maxZoom: 14,
    terrain: { format: 'float32' as const, minZoom: 0, maxZoom: 14, tilePath: '' } }
  const [row] = planTerrainTiles(view, screen, [source], 64)
  const field = new ElevationField([row], new Map([[row.key, new Float32Array([10, 20, 30, 40])]]))
  const { x, y, z } = row.tile
  assert.equal(field.sample((x + 1) / 2 ** z, (y + 1) / 2 ** z), 40)
})

function label(id: string, y: number) {
  return { id, text: id, x: 400, y, priority: 1, appearedAt: 10, opacity: 1,
    left: 360, top: y - 10, width: 80, height: 20, path: [{ x: 400, y }],
    bounds: { left: 360, top: y - 10, width: 80, height: 20 } }
}

test('projected retained labels and icons cannot obscure each other after a DEM loads', () => {
  const surface = buildTerrainSurface(view, screen, (_, y) => y > centerY ? 3500 : 0)!
  const labels = [label('town', 270), label('road', 308), label('valley', 190)]
  const icons = [{ id: 'poi', x: 400, y: 333, size: 20, left: 390, top: 323, priority: 1,
    icon: 'hotel' as const }]
  assert.equal(relief.drapeSymbols({ labels, icons }, null).labels.length, 3)
  const placed = relief.drapeSymbols({ labels, icons }, surface)
  assert.deepEqual(placed.labels.map(l => l.id), ['town', 'valley'])
  assert.equal(placed.icons.length, 0)
  assert.deepEqual(relief.drapeSymbols({ labels, icons: [{ ...icons[0], icon: 'aerodrome' }] },
    surface).labels.map(l => l.id), ['valley'])
  assert.equal(labels[1].y, 308)
})

test('inverse frame projection preserves screen offsets, path geometry and fade timestamps', () => {
  const surface = buildTerrainSurface(view, screen, (_, y) => y > centerY ? 450 : 0)!
  const placed = relief.drapeSymbols({ labels: [label('curve', 380)], icons: [] }, surface)
  const screenLabel = placed.labels[0]
  assert.ok(screenLabel.y < 380)
  const [restored] = relief.flattenSymbols(placed, surface).labels
  near(restored.y, 380)
  near(restored.bounds!.top, 370)
  near(restored.path![0].y, 380)
  assert.equal(restored.appearedAt, 10)
  assert.equal(restored.opacity, 1)
})
