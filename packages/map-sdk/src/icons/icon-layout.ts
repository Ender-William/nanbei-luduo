/** 屏幕空间 POI 图标布局：按 rank/类别排序并做矩形碰撞剔除。 */

import type { IconBox, IconCandidate } from './icon-catalog.ts'

export interface IconLayoutOptions {
  retained?: readonly IconBox[]
  allowPartial?: boolean
  size?: number
  maxIcons?: number
  padding?: number
  viewportWidth: number
  viewportHeight: number
  obstacles?: readonly {
    left: number
    top: number
    width: number
    height: number
  }[]
}

const DEFAULT_SIZE = 20
const DEFAULT_MAX_ICONS = 80
const DEFAULT_PADDING = 1
const LOW_ZOOM_MAX_ICONS = 48
const FULL_ICON_MIN_ZOOM = 16

/** 低缩放只保留高优先图标，避免 POI 符号压过道路与地名。 */
export function visibleIconLimit(zoom: number): number {
  return zoom < FULL_ICON_MIN_ZOOM
    ? LOW_ZOOM_MAX_ICONS
    : DEFAULT_MAX_ICONS
}

export function layoutIcons(
  candidates: readonly IconCandidate[],
  options: IconLayoutOptions,
): IconBox[] {
  const size = options.size ?? DEFAULT_SIZE
  const maxIcons = options.maxIcons ?? DEFAULT_MAX_ICONS
  const padding = options.padding ?? DEFAULT_PADDING
  const ordered = [...candidates].sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority
    return left.id.localeCompare(right.id)
  })
  const placed = [...(options.retained ?? [])]
  const seen = new Set(placed.map(icon => icon.id))
  for (const candidate of ordered) {
    if (placed.length >= maxIcons) break
    if (seen.has(candidate.id)) continue
    const left = candidate.x - size / 2
    const top = candidate.y - size / 2
    const outside = options.allowPartial
      ? left + size <= 0 || top + size <= 0 || left >= options.viewportWidth || top >= options.viewportHeight
      : left < 0 || top < 0 || left + size > options.viewportWidth || top + size > options.viewportHeight
    if (outside) continue
    const box: IconBox = { ...candidate, left, top, size }
    const candidatePadding = paddingFor(box, padding)
    if (options.obstacles?.some(
      (rect) => overlapsRect(box, rect, candidatePadding),
    )) {
      continue
    }
    if (placed.some((other) => overlaps(
      box,
      other,
      Math.max(candidatePadding, paddingFor(other, padding)),
    ))) continue
    seen.add(candidate.id)
    placed.push(box)
  }
  return placed
}

function paddingFor(icon: IconBox, basePadding: number): number {
  return Math.max(
    basePadding,
    Math.max(0, (icon.minDistance ?? 0) - icon.size),
  )
}

function overlapsRect(
  icon: IconBox,
  rect: { left: number; top: number; width: number; height: number },
  padding: number,
): boolean {
  return icon.left < rect.left + rect.width + padding
    && icon.left + icon.size + padding > rect.left
    && icon.top < rect.top + rect.height + padding
    && icon.top + icon.size + padding > rect.top
}

function overlaps(left: IconBox, right: IconBox, padding: number): boolean {
  return left.left < right.left + right.size + padding
    && left.left + left.size + padding > right.left
    && left.top < right.top + right.size + padding
    && left.top + left.size + padding > right.top
}
