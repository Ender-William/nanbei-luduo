/** 只跟踪本实例写入的尺寸。宿主随时可以调整响应式样式或接管 canvas。 */
const axes = ['width', 'height'] as const
type Axis = (typeof axes)[number]
interface Dimension {
  original: string | null
  buffer: string | null
  css?: string
}

export class CanvasLayout {
  private readonly canvas: HTMLCanvasElement
  private readonly dimensions = new Map<Axis, Dimension>()

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
  }

  resize(before: DOMRect, changeBuffer: () => void): void {
    const canvas = this.canvas
    for (const axis of axes) {
      const value = canvas.getAttribute(axis)
      const dim = this.dimensions.get(axis)
      if (dim && dim.buffer === value) continue
      this.dimensions.set(axis, { original: value, buffer: value, css: dim?.css })
    }
    changeBuffer()
    const measured = canvas.getBoundingClientRect()
    for (const [axis, dim] of this.dimensions) {
      dim.buffer = canvas.getAttribute(axis)
      // 未设置 CSS 宽高的画布会随像素缓冲放大，防止 DPR 造成连续重排。
      if (canvas.style[axis] || !before[axis] || Math.abs(measured[axis] - before[axis]) <= 1) continue
      canvas.style[axis] = before[axis] + 'px'
      dim.css = canvas.style[axis]
    }
  }

  restore(): void {
    const canvas = this.canvas
    for (const [axis, { original, buffer, css }] of this.dimensions) {
      if (original !== buffer && canvas.getAttribute(axis) === buffer) {
        if (original === null) canvas.removeAttribute(axis)
        else canvas.setAttribute(axis, original)
      }
      if (css && canvas.style[axis] === css) canvas.style[axis] = ''
    }
    this.dimensions.clear()
  }
}
