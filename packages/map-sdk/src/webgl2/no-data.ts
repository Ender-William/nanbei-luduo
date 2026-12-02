import type { Viewport } from '../core/camera.ts'
import type { RGBA, ScreenFillTriangle, ScreenPoint } from '../core/geo-fill.ts'
import type { WorldRect } from '../core/mercator.ts'
import type { LabelBox } from '../text/label-layout.ts'

const COLUMN_WIDTH = 144
const ROW_HEIGHT = 80
export const NO_DATA_TEXT = 'No Data'

/** Keep the pattern attached to the map during pans. Spacing is in CSS pixels. */
export function noDataLabels(viewport: Viewport, origin: ScreenPoint, width: number, height: number): LabelBox[] {
  const labels: LabelBox[] = []
  const first = (anchor: number, step: number) => ((anchor % step) + step) % step - step
  for (let y = first(origin[1], ROW_HEIGHT); y < viewport.height + height / 2; y += ROW_HEIGHT) {
    if (y < -height / 2) continue
    for (let x = first(origin[0], COLUMN_WIDTH); x < viewport.width + width / 2; x += COLUMN_WIDTH) {
      if (x < -width / 2) continue
      labels.push({ id: 'no-data-' + labels.length, text: NO_DATA_TEXT, x, y, width, height,
        priority: 0, left: x - width / 2, top: y - height / 2 })
    }
  }
  return labels
}

/** Cover the pattern with the basemap's clear color before drawing any tiles or overlays. */
export function coverageTriangles(covered: readonly WorldRect[], project: (x: number, y: number) => ScreenPoint,
  color: RGBA): ScreenFillTriangle[] {
  return covered.flatMap(({ minX, minY, maxX, maxY }) => {
    const nw = project(minX, minY), ne = project(maxX, minY)
    const sw = project(minX, maxY), se = project(maxX, maxY)
    return [{ points: [nw, ne, se], color }, { points: [nw, se, sw], color }]
  })
}
