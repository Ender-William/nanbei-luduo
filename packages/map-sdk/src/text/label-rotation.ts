/** 地图标签文字的屏幕空间旋转。 */

export function rotateAround(
  point: readonly [number, number],
  center: readonly [number, number],
  degrees: number,
): readonly [number, number] {
  const radians = degrees * Math.PI / 180
  const cosine = Math.cos(radians)
  const sine = Math.sin(radians)
  const dx = point[0] - center[0]
  const dy = point[1] - center[1]
  return [
    center[0] + dx * cosine - dy * sine,
    center[1] + dx * sine + dy * cosine,
  ]
}
