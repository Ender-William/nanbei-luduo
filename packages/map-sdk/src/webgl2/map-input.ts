/** 地图输入与绘制解耦。所有位置和手势距离均使用 CSS 像素。 */
type Pixel = readonly [number, number]
interface Handlers {
  pan(dx: number, dy: number): void
  zoom(delta: number, from?: Pixel, to?: Pixel): void
  click(at: Pixel): void
}
const DRAG_THRESHOLD = 3
const KEY_STEP_PX = 80
const WHEEL_LINE_PX = 16
const WHEEL_ZOOM_PER_PX = 0.002
const MAX_WHEEL_STEP = 2
const MIN_PINCH_PX = 8
const KEY_DIRECTION: Readonly<Record<string, Pixel>> = {
  ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1],
}

function pinch(a: Pixel, b: Pixel): { center: Pixel; distance: number } {
  return {
    center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    distance: Math.max(MIN_PINCH_PX, Math.hypot(b[0] - a[0], b[1] - a[1])),
  }
}

export class MapInput {
  private readonly canvas: HTMLCanvasElement
  private readonly handlers: Handlers
  private readonly previousTouch: string
  private readonly addedTabIndex: boolean
  private readonly controller = new AbortController()
  private readonly pointers = new Map<number, Pixel>()
  private moved = false

  constructor(canvas: HTMLCanvasElement, handlers: Handlers) {
    this.canvas = canvas
    this.handlers = handlers
    this.previousTouch = canvas.style.touchAction
    this.addedTabIndex = !canvas.hasAttribute('tabindex')
    if (this.addedTabIndex) canvas.tabIndex = 0
    canvas.style.touchAction = 'none'
    const { signal } = this.controller
    canvas.addEventListener('pointerdown', this.onDown, { signal })
    canvas.addEventListener('pointermove', this.onMove, { signal })
    canvas.addEventListener('pointerup', this.onEnd, { signal })
    canvas.addEventListener('pointercancel', this.onEnd, { signal })
    canvas.addEventListener('lostpointercapture', this.onEnd, { signal })
    canvas.addEventListener('wheel', this.onWheel, { signal, passive: false })
    canvas.addEventListener('click', this.onClick, { signal })
    canvas.addEventListener('dblclick', this.onDoubleClick, { signal })
    canvas.addEventListener('keydown', this.onKey, { signal })
  }

  destroy(): void {
    this.controller.abort()
    for (const id of this.pointers.keys()) this.release(id)
    if (this.canvas.style.touchAction === 'none') this.canvas.style.touchAction = this.previousTouch
    if (this.addedTabIndex && this.canvas.tabIndex === 0) this.canvas.removeAttribute('tabindex')
  }

  private pixel(event: MouseEvent): Pixel {
    const rect = this.canvas.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  private release(id: number): void {
    if (!this.pointers.delete(id)) return
    try {
      if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
    } catch {
      // 宿主可能已移除画布，浏览器将自动释放指针。
    }
  }

  private onDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pointers.size >= 2) return
    this.moved = this.pointers.size > 0
    this.pointers.set(event.pointerId, this.pixel(event))
    try {
      this.canvas.setPointerCapture(event.pointerId)
    } catch {
      // 已失去活动指针时继续接受画布内事件。
    }
  }

  private onMove = (event: PointerEvent): void => {
    const start = this.pointers.get(event.pointerId)
    if (!start) return
    const end = this.pixel(event)
    if (this.pointers.size === 2) {
      const [a, b] = this.pointers.values()
      const previous = pinch(a, b)
      this.pointers.set(event.pointerId, end)
      const [u, v] = this.pointers.values()
      const next = pinch(u, v)
      this.handlers.zoom(Math.log2(next.distance / previous.distance), previous.center, next.center)
      return
    }
    const dx = end[0] - start[0], dy = end[1] - start[1]
    if (!this.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    this.moved = true
    this.pointers.set(event.pointerId, end)
    this.handlers.pan(dx, dy)
  }

  private onEnd = (event: PointerEvent): void => { this.release(event.pointerId) }

  private onWheel = (event: WheelEvent): void => {
    if (event.defaultPrevented || !event.deltaY) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? this.canvas.clientHeight : 1
    const step = -event.deltaY * unit * WHEEL_ZOOM_PER_PX
    this.handlers.zoom(Math.max(-MAX_WHEEL_STEP, Math.min(MAX_WHEEL_STEP, step)), this.pixel(event))
  }

  private onClick = (event: MouseEvent): void => {
    if (this.moved || event.defaultPrevented) return
    this.handlers.click(this.pixel(event))
  }

  private onDoubleClick = (event: MouseEvent): void => {
    if (this.moved || event.defaultPrevented) return
    event.preventDefault()
    this.handlers.zoom(event.shiftKey ? -1 : 1, this.pixel(event))
  }

  private onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const direction = KEY_DIRECTION[event.key]
    if (direction) this.handlers.pan(direction[0] * KEY_STEP_PX, direction[1] * KEY_STEP_PX)
    else if (event.key === '+' || event.key === '=') this.handlers.zoom(1)
    else if (event.key === '-' || event.key === '_') this.handlers.zoom(-1)
    else return
    event.preventDefault()
  }
}
