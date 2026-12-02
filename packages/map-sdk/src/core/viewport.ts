/**
 * MapLibre 将画布实际像素限制为 4096；矢量底图必须使用同一上限，
 * 否则超宽屏上两块画布的尺寸不一致，业务覆盖层会与底图像素错位。
 */
export const MAX_CANVAS_DIMENSION = 4096
const ANTIALIAS_PIXEL_THRESHOLD = 3840 * 2160

/**
 * 按 CSS 尺寸与设备像素比推导画布像素比，并保证长边不超过上限。
 * 返回值始终大于 0，超宽画布允许小于 1 以便完整覆盖视口。
 */
export function computePixelRatio(
  cssWidth: number,
  cssHeight: number,
  deviceRatio: number,
  maxDimension = MAX_CANVAS_DIMENSION,
): number {
  const width = Math.max(1, cssWidth)
  const height = Math.max(1, cssHeight)
  const device = Math.max(1, deviceRatio)
  const limit = Math.max(1, maxDimension)
  return Math.min(device, limit / width, limit / height)
}

/**
 * 4K 级画布保留 MSAA 会显著抬高填充成本；小画布继续使用硬件抗锯齿。
 *
 * @param cssWidth CSS 像素宽度
 * @param cssHeight CSS 像素高度
 * @param deviceRatio 设备像素比
 * @returns 实际画布低于 4K 像素预算时返回 true
 */
export function shouldEnableAntialias(
  cssWidth: number,
  cssHeight: number,
  deviceRatio: number,
): boolean {
  const ratio = computePixelRatio(cssWidth, cssHeight, deviceRatio)
  const pixels = Math.max(1, cssWidth)
    * Math.max(1, cssHeight)
    * ratio
    * ratio
  return pixels < ANTIALIAS_PIXEL_THRESHOLD
}
