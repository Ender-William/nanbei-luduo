/** 地图文字标注的纯布局逻辑：去重、优先级排序、视口裁剪与碰撞检测。 */

import { normalizeLabelScale } from './label-measure.ts'
import type { LabelTone } from './label-style.ts'
import {
  labelPathBounds,
  type PathLabelPoint,
} from './path-label.ts'

export interface LabelInput {
  id: string
  text: string
  /** 锚点 CSS 屏幕坐标（要素位置）。 */
  x: number
  y: number
  /** 数值越小越优先。 */
  priority: number
  /** 相对基础字号的倍率；默认 1。 */
  scale?: number
  /** 文字顺时针旋转角度，单位度；默认水平。 */
  rotation?: number
  /** Organic Maps 标签类别，用于选择文字色与 halo。 */
  tone?: LabelTone
  /** `center` 用于沿线道路名；默认 `offset` 保持 POI 上方避让。 */
  placement?: 'offset' | 'center'
  /** 简单文字可沿此屏幕折线逐字排布。 */
  path?: readonly PathLabelPoint[]
}

export interface LabelBox extends LabelInput {
  appearedAt?: number
  opacity?: number
  left: number
  top: number
  width: number
  height: number
  /** 旋转后轴对齐包围盒宽高；未设置时等同 width/height。 */
  boxWidth?: number
  boxHeight?: number
  /** 曲线文字实际覆盖的屏幕包围盒。 */
  bounds?: LayoutRect
}

export interface LabelLayoutOptions {
  retained?: readonly LabelBox[]
  allowPartial?: boolean
  maxLabels?: number
  padding?: number
  viewportWidth: number
  viewportHeight: number
  lineHeight: number
  /** 已被图标等元素占用的矩形，标签必须避让。 */
  obstacles?: readonly LayoutRect[]
}

export interface LayoutRect {
  left: number
  top: number
  width: number
  height: number
}

const DEFAULT_MAX_LABELS = 120
const DEFAULT_PADDING = 2
const MAX_LABEL_ROTATION = 80

/**
 * 按优先级放置不重叠的标签。文本相同或仅大小写/空白不同的标签只保留
 * 优先级最高的一条，避免同一地名在相邻瓦片重复绘制。
 */
export function layoutLabels(
  inputs: readonly LabelInput[],
  measure: (text: string, scale: number) => number,
  options: LabelLayoutOptions,
): LabelBox[] {
  const maxLabels = options.maxLabels ?? DEFAULT_MAX_LABELS
  const padding = options.padding ?? DEFAULT_PADDING
  const ordered = [...inputs].sort(compareLabels)
  const placed = [...(options.retained ?? [])]
  const seen = new Set(placed.map(label => normalizeText(label.text)))
  for (const input of ordered) {
    if (placed.length >= maxLabels) break
    const text = input.text.trim()
    if (!text) continue
    const key = normalizeText(text)
    if (seen.has(key)) continue
    const scale = normalizeLabelScale(input.scale)
    const width = measure(text, scale)
    const height = options.lineHeight * scale
    const pathBounds = input.path
      ? labelPathBounds(input.path, width, height)
      : null
    if (input.path && !pathBounds) continue
    const rotation = normalizeRotation(input.rotation)
    const rotated = rotatedSize(width, height, rotation)
    if (width <= 0) continue
    let accepted: LabelBox | null = null
    for (const placement of placements(
      input,
      width,
      height,
      rotated.width,
      rotated.height,
    )) {
      const box: LabelBox = {
        ...input,
        text,
        scale,
        rotation,
        width,
        height,
        boxWidth: rotated.width,
        boxHeight: rotated.height,
        bounds: pathBounds ?? undefined,
        left: placement.left,
        top: placement.top,
      }
      const rect = labelScreenBounds(box)
      const outside = options.allowPartial
        ? rect.left + rect.width <= 0 || rect.top + rect.height <= 0 || rect.left >= options.viewportWidth || rect.top >= options.viewportHeight
        : rect.left < 0 || rect.top < 0 || rect.left + rect.width > options.viewportWidth || rect.top + rect.height > options.viewportHeight
      if (outside) continue
      const blocked = options.obstacles?.some(
        (rect) => rectsOverlap(labelScreenBounds(box), rect, padding),
      )
      if (blocked) continue
      if (placed.some((other) => overlaps(box, other, padding))) continue
      accepted = box
      break
    }
    if (accepted) {
      seen.add(key)
      placed.push(accepted)
    }
  }
  return placed
}

function placements(
  input: LabelInput,
  width: number,
  height: number,
  boxWidth: number,
  boxHeight: number,
): Array<{
  left: number
  top: number
  boxLeft: number
  boxTop: number
}> {
  const centered = (centerX: number, centerY: number) => ({
    left: centerX - width / 2,
    top: centerY - height / 2,
    boxLeft: centerX - boxWidth / 2,
    boxTop: centerY - boxHeight / 2,
  })
  if (input.path || input.placement === 'center') {
    return [centered(input.x, input.y)]
  }
  return [
    centered(input.x, input.y - 4 - boxHeight / 2),
    centered(input.x, input.y - 12 - boxHeight / 2),
    centered(input.x + 10 + boxWidth / 2, input.y),
    centered(input.x - 10 - boxWidth / 2, input.y),
    centered(input.x, input.y + 8 + boxHeight / 2),
  ]
}

export function rectsOverlap(
  left: LayoutRect,
  right: LayoutRect,
  padding: number,
): boolean {
  return left.left < right.left + right.width + padding
    && left.left + left.width + padding > right.left
    && left.top < right.top + right.height + padding
    && left.top + left.height + padding > right.top
}

function compareLabels(left: LabelInput, right: LabelInput): number {
  if (left.priority !== right.priority) return left.priority - right.priority
  if (left.text !== right.text) return left.text.localeCompare(right.text)
  return left.id.localeCompare(right.id)
}

function normalizeText(text: string): string {
  return text.trim().toLocaleLowerCase()
}

function overlaps(
  left: LabelBox,
  right: LabelBox,
  padding: number,
): boolean {
  return rectsOverlap(
    labelScreenBounds(left),
    labelScreenBounds(right),
    padding,
  )
}

function normalizeRotation(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const normalized = ((value + 180) % 360 + 360) % 360 - 180
  return Math.max(
    -MAX_LABEL_ROTATION,
    Math.min(MAX_LABEL_ROTATION, normalized),
  )
}

function rotatedSize(
  width: number,
  height: number,
  rotation: number,
): { width: number; height: number } {
  const radians = rotation * Math.PI / 180
  const cosine = Math.abs(Math.cos(radians))
  const sine = Math.abs(Math.sin(radians))
  return {
    width: width * cosine + height * sine,
    height: width * sine + height * cosine,
  }
}

/** 返回标签最终屏幕包围盒；曲线标签优先使用实际路径 bounds。 */
export function labelScreenBounds(label: LabelBox): LayoutRect {
  if (label.bounds) return label.bounds
  const boxWidth = label.boxWidth ?? label.width
  const boxHeight = label.boxHeight ?? label.height
  return {
    left: label.left + label.width / 2 - boxWidth / 2,
    top: label.top + label.height / 2 - boxHeight / 2,
    width: boxWidth,
    height: boxHeight,
  }
}
