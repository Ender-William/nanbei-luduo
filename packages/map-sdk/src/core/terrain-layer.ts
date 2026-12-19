/** 将高程网格投影为基础渲染器可消费的地形面图层。 */

import type { VectorTileLayer } from './vector-tile.ts'
import type { TerrainMesh } from './terrain-mesh.ts'

const DEFAULT_EXTENT = 4096
const HEIGHT_PIXELS_PER_METER = 0.08

export function buildTerrainVectorLayer(
  mesh: TerrainMesh,
  pitch: number,
  extent = DEFAULT_EXTENT,
): VectorTileLayer {
  const features = []
  const size = mesh.width
  for (let row = 0; row < size - 1; row += 1) {
    for (let column = 0; column < size - 1; column += 1) {
      const topLeft = row * size + column
      const topRight = topLeft + 1
      const bottomLeft = topLeft + size
      const bottomRight = bottomLeft + 1
      features.push(
        terrainFeature(
          features.length,
          [topLeft, topRight, bottomLeft],
          mesh,
          pitch,
          extent,
        ),
        terrainFeature(
          features.length + 1,
          [topRight, bottomRight, bottomLeft],
          mesh,
          pitch,
          extent,
        ),
      )
    }
  }
  return { name: 'terrain', extent, features }
}

function terrainFeature(
  id: number,
  indices: readonly number[],
  mesh: TerrainMesh,
  pitch: number,
  extent: number,
) {
  const geometry = [indices.map((index) => projectPoint(
    index,
    mesh,
    pitch,
    extent,
  ))]
  const elevation = indices.reduce(
    (total, index) => total + mesh.elevations[index],
    0,
  ) / indices.length
  return {
    id,
    type: 'polygon' as const,
    properties: {
      elevation,
      shade: normalizeElevation(elevation, mesh),
    },
    geometry,
  }
}

function projectPoint(
  index: number,
  mesh: TerrainMesh,
  pitch: number,
  extent: number,
): [number, number] {
  const offset = index * 3
  const x = mesh.vertices[offset] * extent
  const y = mesh.vertices[offset + 1] * extent
  const elevation = mesh.vertices[offset + 2]
  const pitchFactor = Math.sin(Math.max(0, Math.min(85, pitch))
    * Math.PI / 180)
  return [x, y - elevation * HEIGHT_PIXELS_PER_METER * pitchFactor]
}

function normalizeElevation(value: number, mesh: TerrainMesh): number {
  const range = mesh.maxElevation - mesh.minElevation
  if (range <= 0) return 0.5
  return (value - mesh.minElevation) / range
}
