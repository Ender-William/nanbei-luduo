/** MVT 多环面的外环/洞分组。 */

import type { VectorPoint } from './vector-tile.ts'

const MIN_RING_POINTS = 3
const ZERO_AREA = 0

/**
 * 将 MVT 环序列拆成多边形。
 *
 * MVT 不同生成器的整体绕向并不固定；首环只确定当前要素的外环方向，
 * 后续同向环开启新外环，反向环归入当前外环的洞。固定按正面积为
 * 外环会把部分生成器输出中的多建筑要素误挖空。
 */
export function groupPolygonRings(
  rings: readonly VectorPoint[][],
): VectorPoint[][][] {
  const polygons: VectorPoint[][][] = []
  let current: VectorPoint[][] = []
  let outerIsNegative: boolean | undefined

  for (const ring of rings) {
    if (ring.length < MIN_RING_POINTS) continue
    const area = signedArea(ring)
    if (area === ZERO_AREA) continue
    const isNegative = area < 0
    outerIsNegative ??= isNegative
    if (isNegative === outerIsNegative) {
      if (current.length > 0) polygons.push(current)
      current = [ring]
      continue
    }
    if (current.length > 0) current.push(ring)
  }
  if (current.length > 0) polygons.push(current)
  return polygons
}

function signedArea(ring: readonly VectorPoint[]): number {
  let area = 0
  for (let index = 0; index < ring.length; index += 1) {
    const current = ring[index]
    const next = ring[(index + 1) % ring.length]
    area += current[0] * next[1] - next[0] * current[1]
  }
  return area / 2
}
