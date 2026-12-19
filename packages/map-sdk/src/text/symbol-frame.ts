import { Camera, type ViewState, type Viewport } from '../core/camera.ts'
import type { IconBox } from '../icons/icon-catalog.ts'
import { labelScreenBounds, type LabelBox, type LayoutRect } from './label-layout.ts'

export interface Symbols { labels: LabelBox[]; icons: IconBox[] }
export interface SymbolFrame extends Symbols { view: ViewState; viewport: Viewport }

const APPEAR_MS = 160

function intersects(rect: LayoutRect, viewport: Viewport): boolean {
  return rect.left + rect.width > 0 && rect.top + rect.height > 0
    && rect.left < viewport.width && rect.top < viewport.height
}

/** Retain collision winners in geographic space until their last visible pixel exits. */
export function panSymbols(frame: SymbolFrame | undefined, camera: Camera, viewport: Viewport): Symbols | null {
  const view = camera.getView()
  if (!frame || view.zoom !== frame.view.zoom || view.bearing !== frame.view.bearing
    || view.pitch !== frame.view.pitch) return null
  const [x, y] = camera.project(frame.view.center, viewport)
  const dx = x - frame.viewport.width / 2, dy = y - frame.viewport.height / 2
  if (dx === 0 && dy === 0 && viewport.width === frame.viewport.width
      && viewport.height === frame.viewport.height) return frame
  const shifted = <T extends {left: number; top: number}>(box: T): T =>
    ({ ...box, left: box.left + dx, top: box.top + dy })
  const labels = frame.labels.filter(label => intersects(shifted(labelScreenBounds(label)), viewport))
    .map(label => ({ ...shifted(label), x: label.x + dx, y: label.y + dy,
      bounds: label.bounds && shifted(label.bounds),
      path: label.path?.map(p => ({ x: p.x + dx, y: p.y + dy })) }))
  const icons = frame.icons.map(icon => ({ ...shifted(icon), x: icon.x + dx, y: icon.y + dy }))
    .filter(icon => intersects({ ...icon, width: icon.size, height: icon.size }, viewport))
  return { labels, icons }
}

/** Only newcomers fade in. Translation preserves their original timestamp. */
export function advanceSymbolOpacity(symbols: Symbols, now: number, sameScale: boolean): boolean {
  let animating = false
  for (const group of [symbols.labels, symbols.icons]) {
    for (const symbol of group) {
      symbol.appearedAt ??= sameScale ? now : now - APPEAR_MS
      symbol.opacity = Math.min(1, Math.max(0, (now - symbol.appearedAt) / APPEAR_MS))
      if (symbol.opacity < 1) animating = true
    }
  }
  return animating
}
