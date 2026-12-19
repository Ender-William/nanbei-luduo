/** 视口内连续的正交高程曲面。着色、绘制、标注和反投影共享相同的三角形。 */
import { pitchScale, type ViewState, type Viewport } from './camera.ts'
import { lonLatToWorld } from './mercator.ts'

const EARTH_CIRCUMFERENCE = 40075016.686
const RAD = Math.PI / 180
const STEP_PX = 12
const MAX_INTERVALS = 240
const MIN_SLOPE = 0.18
const MAX_OFFSET_PX = 220
const INVERSE_STEPS = 25
const VERTEX_SIZE = 4

export interface TerrainSurface extends Viewport {
  cols: number
  rows: number
  /** 每点包含底图 u、v、投影后 v 与光照强度，纵轴从上往下。 */
  vertices: Float32Array
  indices: Uint16Array
}

type Sample = (x: number, y: number) => number | null

function intervals(size: number): number {
  return Math.min(MAX_INTERVALS, Math.max(2, 2 * Math.ceil(size / (2 * STEP_PX))))
}

function sampleGrid(view: ViewState, surface: TerrainSurface, sample: Sample): Float32Array | null {
  const { cols, rows, width, height } = surface
  const [cx, cy] = lonLatToWorld(view.center)
  const scale = 256 * 2 ** view.zoom
  const cosine = Math.cos(view.bearing * RAD) / scale
  const sine = Math.sin(view.bearing * RAD) / scale
  const elevations = new Float32Array((cols + 1) * (rows + 1))
  let any = false
  for (let j = 0; j <= rows; j++) {
    const dy = (j / rows - 0.5) * height / pitchScale(view)
    for (let i = 0; i <= cols; i++) {
      const dx = (i / cols - 0.5) * width
      const h = sample(cx + cosine * dx + sine * dy, cy - sine * dx + cosine * dy)
      elevations[j * (cols + 1) + i] = h ?? NaN
      if (h !== null) any = true
    }
  }
  return any ? elevations : null
}

function slope(a: number, b: number, distance: number): number {
  return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / distance : 0
}

/** 固定地理西北方向光源，平地和缺失数据保留原色。 */
function lighting(view: ViewState, surface: TerrainSurface, h: Float32Array, meters: number) {
  const { cols, rows, width, height } = surface
  const stride = cols + 1
  const angle = (view.bearing + 45) * RAD
  const sx = Math.cos(angle), sy = Math.sin(angle)
  const groundX = 2 * meters * width / cols
  const groundY = 2 * meters * height / rows / pitchScale(view)
  return (k: number) => {
    if (!Number.isFinite(h[k])) return 1
    const dx = k % stride === 0 || k % stride === cols ? 0 : slope(h[k - 1], h[k + 1], groundX)
    const dy = slope(h[k - stride], h[k + stride], groundY)
    const light = (1 + dx * sx + dy * sy) / Math.sqrt(1 + dx * dx + dy * dy)
    return Math.min(1.13, Math.max(0.62, 0.56 + 0.44 * light))
  }
}

/** 在高差过陡的地方约束相邻行，保持顶部和底部闭合及坐标可逆。 */
function projectGrid(view: ViewState, surface: TerrainSurface, h: Float32Array): void {
  const { cols, rows, height, vertices } = surface
  const meters = EARTH_CIRCUMFERENCE * Math.cos(view.center[1] * RAD) / (256 * 2 ** view.zoom)
  const shade = lighting(view, surface, h, meters)
  const center = h[Math.floor(h.length / 2)]
  const base = Number.isFinite(center) ? center : 0
  const scale = Math.sin(view.pitch * RAD) / meters / height
  const limit = Math.min(0.28, MAX_OFFSET_PX / height)
  for (let k = 0; k < h.length; k++) {
    const p = k * VERTEX_SIZE
    const u = k % (cols + 1) / cols, v = Math.floor(k / (cols + 1)) / rows
    const cap = Math.min(limit, Math.min(v, 1 - v) * (1 - MIN_SLOPE))
    const offset = !cap || !Number.isFinite(h[k]) ? 0 : cap * Math.tanh((h[k] - base) * scale / cap)
    vertices[p] = u
    vertices[p + 1] = v
    vertices[p + 2] = v - offset
    vertices[p + 3] = shade(k)
  }
  // 从中心行向两侧约束坡度，避免视口北面的陡坡把相机中心挤向南侧。
  const stride = (cols + 1) * VERTEX_SIZE
  const centerRow = rows / 2 * stride
  const step = MIN_SLOPE / rows
  for (let p = centerRow - 2; p > stride; p -= VERTEX_SIZE) {
    vertices[p] = Math.min(vertices[p], vertices[p + stride] - step)
  }
  for (let p = centerRow + stride + 2; p < rows * stride; p += VERTEX_SIZE) {
    vertices[p] = Math.max(vertices[p], vertices[p - stride] + step)
  }
}

function triangles(cols: number, rows: number): Uint16Array {
  const indices = new Uint16Array(cols * rows * 6)
  for (let i = 0; i < cols * rows; i++) {
    const a = i + Math.floor(i / cols), b = a + cols + 1
    indices.set([a, a + 1, b, a + 1, b + 1, b], i * 6)
  }
  return indices
}

export function buildTerrainSurface(
  view: ViewState, viewport: Viewport, sample: Sample,
): TerrainSurface | null {
  if (!view.pitch || viewport.width <= 0 || viewport.height <= 0) return null
  const cols = intervals(viewport.width), rows = intervals(viewport.height)
  const vertices = new Float32Array((cols + 1) * (rows + 1) * VERTEX_SIZE)
  const surface = { ...viewport, cols, rows, vertices, indices: triangles(cols, rows) }
  const h = sampleGrid(view, surface, sample)
  if (!h) return null
  projectGrid(view, surface, h)
  return surface
}

/** 与 GPU 一样沿右上至左下的对角线选择三角形。 */
export function surfaceY(surface: TerrainSurface | null, x: number, y: number): number {
  if (!surface || x < 0 || y <= 0 || x > surface.width || y >= surface.height) return y
  const { vertices, cols, rows, width, height } = surface
  const u = x / width * cols, v = y / height * rows
  const i = Math.min(cols - 1, Math.floor(u)), j = Math.min(rows - 1, Math.floor(v))
  const dx = u - i, dy = v - j
  const a = (j * (cols + 1) + i) * VERTEX_SIZE + 2
  const b = a + (cols + 1) * VERTEX_SIZE
  if (dx + dy <= 1) {
    return height * (vertices[a] * (1 - dx - dy) + vertices[a + VERTEX_SIZE] * dx + vertices[b] * dy)
  }
  return height * (vertices[b + VERTEX_SIZE] * (dx + dy - 1)
    + vertices[b] * (1 - dx) + vertices[a + VERTEX_SIZE] * (1 - dy))
}

export function flatY(surface: TerrainSurface | null, x: number, y: number): number {
  if (!surface || x < 0 || y <= 0 || x > surface.width || y >= surface.height) return y
  let low = 0, high = surface.height
  for (let i = 0; i < INVERSE_STEPS; i++) {
    const mid = (low + high) / 2
    if (surfaceY(surface, x, mid) < y) low = mid
    else high = mid
  }
  return (low + high) / 2
}
