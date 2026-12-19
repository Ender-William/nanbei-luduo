/** 按地图版本和实际归属取样，DEM 与底图可以使用不同的层级。 */
import type { ViewState, Viewport } from './camera.ts'
import { planVectorTileCoverage, type CoveredVectorTile, type VectorTileSource } from './tile-coverage.ts'

export const MAX_GRID_SIDE = 1025
const CACHE_SIDE = 65

export function planTerrainTiles(
  view: ViewState, viewport: Viewport, sources: readonly VectorTileSource[], limit: number,
): CoveredVectorTile[] {
  if (!view.pitch) return []
  const available = sources.flatMap(source => source.region && source.terrain ? [{
    ...source, minZoom: Math.max(source.minZoom, source.terrain.minZoom), maxZoom: source.terrain.maxZoom,
  }] : [])
  return planVectorTileCoverage(view, viewport, available, limit)
    .map(row => ({ ...row, key: row.key + ':terrain' }))
}

function bilinear(data: Float32Array, side: number, u: number, v: number): number {
  const x = Math.min(1, Math.max(0, u)) * (side - 1)
  const y = Math.min(1, Math.max(0, v)) * (side - 1)
  const i = Math.min(side - 2, Math.floor(x)), j = Math.min(side - 2, Math.floor(y))
  const at = j * side + i
  const upper = data[at] + (data[at + 1] - data[at]) * (x - i)
  const lower = data[at + side] + (data[at + side + 1] - data[at + side]) * (x - i)
  return upper + (lower - upper) * (y - j)
}

/** 限制每块解码后的常驻内存，保留角点与共享边。 */
export function elevationGrid(data: Float32Array): Float32Array {
  const side = Math.sqrt(data.length)
  if (!Number.isInteger(side) || side < 2 || side > MAX_GRID_SIDE || !data.every(Number.isFinite)) {
    throw new Error('无效的方形高程网格')
  }
  if (side <= CACHE_SIDE) return data
  const output = new Float32Array(CACHE_SIDE ** 2)
  for (let i = 0; i < output.length; i++) {
    const u = (i % CACHE_SIDE) / (CACHE_SIDE - 1)
    const v = Math.floor(i / CACHE_SIDE) / (CACHE_SIDE - 1)
    output[i] = bilinear(data, side, u, v)
  }
  return output
}

interface GridTile { row: CoveredVectorTile; data: Float32Array; side: number }
type Level = Map<number, GridTile[]>

function sampleAt(tiles: GridTile[] | undefined, x: number, y: number, count: number) {
  if (!tiles) return null
  for (const { row, data, side } of tiles) {
    for (const rect of row.coverage) {
      if (x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY) {
        return bilinear(data, side, x * count - row.tile.x, y * count - row.tile.y)
      }
    }
  }
  return null
}

export class ElevationField {
  private readonly levels = new Map<number, Level>()

  constructor(plan: readonly CoveredVectorTile[], grids: ReadonlyMap<string, Float32Array>) {
    for (const row of plan) {
      const data = grids.get(row.key)
      if (!data) continue
      const { x, y, z } = row.tile
      const count = 2 ** z
      const level: Level = this.levels.get(count) ?? new Map()
      const key = x + y * count
      const entries = level.get(key) ?? []
      entries.push({ row, data, side: Math.sqrt(data.length) })
      level.set(key, entries)
      this.levels.set(count, level)
    }
  }

  get empty(): boolean { return this.levels.size === 0 }

  sample(x: number, y: number): number | null {
    for (const [count, level] of this.levels) {
      const u = x * count, v = y * count
      const key = Math.floor(u) + Math.floor(v) * count
      let value = sampleAt(level.get(key), x, y, count)
      if (value === null && Number.isInteger(u)) value = sampleAt(level.get(key - 1), x, y, count)
      if (value === null && Number.isInteger(v)) value = sampleAt(level.get(key - count), x, y, count)
      if (value === null && Number.isInteger(u) && Number.isInteger(v)) {
        value = sampleAt(level.get(key - count - 1), x, y, count)
      }
      if (value !== null) return value
    }
    return null
  }
}
