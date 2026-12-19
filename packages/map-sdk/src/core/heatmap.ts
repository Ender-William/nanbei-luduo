/** 热力图输入与渲染参数；渲染在浏览器 GPU 完成，不上传点位到服务端。 */

export interface HeatmapPoint {
  lon: number
  lat: number
  weight?: number
}

export interface ScreenHeatmapPoint {
  x: number
  y: number
  weight: number
}

export interface HeatmapOptions {
  /** CSS 像素半径。 */
  radius?: number
  /** 最高不透明度 0–1。 */
  maxOpacity?: number
  /** 密度增益。 */
  intensity?: number
  /** 离屏目标相对画布的分辨率比例。 */
  resolution?: number
}

export interface ResolvedHeatmapOptions {
  radius: number
  maxOpacity: number
  intensity: number
  resolution: number
}

export const MAX_HEATMAP_POINTS = 20_000

export function resolveHeatmapOptions(
  options: HeatmapOptions = {},
): ResolvedHeatmapOptions {
  return {
    radius: clamp(options.radius ?? 32, 4, 160),
    maxOpacity: clamp(options.maxOpacity ?? 0.72, 0.05, 1),
    intensity: clamp(options.intensity ?? 1, 0.1, 8),
    resolution: clamp(options.resolution ?? 0.5, 0.25, 1),
  }
}

export function clampWeight(weight: number | undefined): number {
  if (!Number.isFinite(weight)) return 1
  return Math.max(0, Math.min(4, weight as number))
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}
