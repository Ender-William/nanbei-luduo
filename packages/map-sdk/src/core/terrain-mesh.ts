/** 把规则高程网格转换为可绘制的三角形网格。 */

export interface TerrainMesh {
  width: number
  height: number
  vertices: Float32Array
  indices: Uint32Array
  elevations: Float32Array
  minElevation: number
  maxElevation: number
}

export function buildTerrainMesh(elevations: Float32Array): TerrainMesh {
  const size = Math.sqrt(elevations.length)
  if (!Number.isInteger(size) || size < 2) {
    throw new Error('terrain 高程网格必须是至少 2x2 的正方形')
  }
  if (elevations.some((value) => !Number.isFinite(value))) {
    throw new Error('terrain 高程网格含有非法数值')
  }
  const vertices = buildVertices(elevations, size)
  const indices = buildIndices(size)
  const [minElevation, maxElevation] = elevationRange(elevations)
  return {
    width: size,
    height: size,
    vertices,
    indices,
    elevations: new Float32Array(elevations),
    minElevation,
    maxElevation,
  }
}

function elevationRange(values: Float32Array): [number, number] {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const value of values) {
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return [min, max]
}

function buildVertices(elevations: Float32Array, size: number): Float32Array {
  const vertices = new Float32Array(elevations.length * 3)
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const index = row * size + column
      const offset = index * 3
      vertices[offset] = column / (size - 1)
      vertices[offset + 1] = row / (size - 1)
      vertices[offset + 2] = elevations[index]
    }
  }
  return vertices
}

function buildIndices(size: number): Uint32Array {
  const indices: number[] = []
  for (let row = 0; row < size - 1; row += 1) {
    for (let column = 0; column < size - 1; column += 1) {
      const topLeft = row * size + column
      const topRight = topLeft + 1
      const bottomLeft = topLeft + size
      const bottomRight = bottomLeft + 1
      indices.push(topLeft, topRight, bottomLeft, topRight, bottomRight, bottomLeft)
    }
  }
  return new Uint32Array(indices)
}
