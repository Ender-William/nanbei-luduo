/** 锚点随地形升降，字形与图标保留像素尺寸。碰撞检查始终在最终屏幕坐标进行。 */
import { flatY, surfaceY, type TerrainSurface } from '../core/terrain-surface.ts'
import type { IconBox } from '../icons/icon-catalog.ts'
import { labelScreenBounds, rectsOverlap, type LayoutRect } from './label-layout.ts'
import type { Symbols } from './symbol-frame.ts'

export function iconRect(icon: IconBox): LayoutRect {
  return { left: icon.left, top: icon.top, width: icon.size, height: icon.size }
}

function shift(symbols: Symbols, surface: TerrainSurface, project: typeof surfaceY): Symbols {
  const icons = symbols.icons.map(icon => {
    const y = project(surface, icon.x, icon.y)
    return { ...icon, y, top: icon.top + y - icon.y }
  })
  const labels = symbols.labels.map(label => {
    const y = project(surface, label.x, label.y), dy = y - label.y
    const bounds = label.bounds && { ...label.bounds, top: label.bounds.top + dy }
    const path = label.path?.map(p => ({ x: p.x, y: p.y + dy }))
    return { ...label, y, top: label.top + dy, bounds, path }
  })
  return { labels, icons }
}

/** 保留上一帧的显示顺序和淡入时间。只在曲面变化导致实际重叠时让位。 */
export function drapeSymbols(symbols: Symbols, surface: TerrainSurface | null): Symbols {
  if (!surface) return symbols
  const projected = shift(symbols, surface, surfaceY)
  const occupied: LayoutRect[] = []
  const reserve = (box: LayoutRect) => {
    if (occupied.some(other => rectsOverlap(box, other, 0))) return false
    occupied.push(box)
    return true
  }
  const icons = projected.icons.filter(icon => icon.icon === 'aerodrome' && reserve(iconRect(icon)))
  const labels = projected.labels.filter(label => reserve(labelScreenBounds(label)))
  icons.push(...projected.icons.filter(icon => icon.icon !== 'aerodrome' && reserve(iconRect(icon))))
  return { labels, icons }
}

/** 存储平面锚点，下一帧可按地理位置平移后再投影到新的地形曲面。 */
export function flattenSymbols(symbols: Symbols, surface: TerrainSurface | null): Symbols {
  return surface ? shift(symbols, surface, flatY) : symbols
}
