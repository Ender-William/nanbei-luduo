/** 标签宽度测量与布局共用同一字号倍率归一化规则。 */

export const LABEL_BASE_FONT_SIZE_CSS = 13

const MIN_LABEL_SCALE = 0.75
const MAX_LABEL_SCALE = 1.8

/**
 * 把标签字号倍率限制在布局可接受范围；非法值按基础字号处理。
 */
export function normalizeLabelScale(value: number | undefined): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(
    MIN_LABEL_SCALE,
    Math.min(MAX_LABEL_SCALE, value as number),
  )
}

/**
 * 测量标签在屏幕上的实际宽度，避免放大文字仍使用未放大的碰撞盒。
 */
export function measureScaledLabel(
  text: string,
  scale: number | undefined,
  measureBase: (text: string) => number,
): number {
  return measureBase(text) * normalizeLabelScale(scale)
}

/**
 * 把 MapCSS 基础字号倍率换算为字形图集的绘制倍率。
 *
 * 图集可以用更高的字面（例如 17px）提高栅格清晰度，但标签字号始终以
 * Organic Maps 的 13px 基础层级表达；绘制时必须把二者分开。
 */
export function labelScaleForAtlas(
  scale: number | undefined,
  atlasFontSizeCss: number,
): number {
  const normalized = normalizeLabelScale(scale)
  if (!Number.isFinite(atlasFontSizeCss) || atlasFontSizeCss <= 0) {
    return normalized
  }
  return normalized * LABEL_BASE_FONT_SIZE_CSS / atlasFontSizeCss
}
