/**
 * 本地 POI 图标图集：用 canvas 绘制白色象形符号，渲染时按类别着色。
 * 图标完全内置，不依赖 sprite 下载或外部图标 CDN。
 */

import { ICON_DEFINITIONS, type IconId } from './icon-catalog.ts'

const ATLAS_SIZE = 512
const COLUMNS = 4
const CELL = ATLAS_SIZE / COLUMNS

export interface IconCell {
  u0: number
  v0: number
  u1: number
  v1: number
}

export class IconAtlas {
  readonly canvas: HTMLCanvasElement
  private readonly cells = new Map<IconId, IconCell>()
  private dirty = false
  private currentGeneration = 0

  constructor() {
    this.canvas = document.createElement('canvas')
    this.canvas.width = ATLAS_SIZE
    this.canvas.height = ATLAS_SIZE
    const context = this.canvas.getContext('2d')
    if (!context) throw new Error('无法创建图标图集画布')
    context.fillStyle = '#ffffff'
    context.strokeStyle = '#ffffff'
    context.lineWidth = 8
    context.lineCap = 'round'
    context.lineJoin = 'round'
    ICON_DEFINITIONS.forEach((definition, index) => {
      const column = index % COLUMNS
      const row = Math.floor(index / COLUMNS)
      const left = column * CELL
      const top = row * CELL
      context.save()
      context.translate(left, top)
      drawIcon(context, definition.id)
      context.restore()
      this.cells.set(definition.id, {
        u0: left / ATLAS_SIZE,
        v0: top / ATLAS_SIZE,
        u1: (left + CELL) / ATLAS_SIZE,
        v1: (top + CELL) / ATLAS_SIZE,
      })
    })
  }

  get generation(): number {
    return this.currentGeneration
  }

  /** 服务端 sprite 到达后覆盖内置图集；失败时保留本地降级。 */
  async loadSprite(
    url: string,
    token: string | null = null,
    fetchImpl = fetch,
    defaultHeaders?: HeadersInit,
    signal?: AbortSignal,
  ): Promise<void> {
    const headers = new Headers(defaultHeaders)
    if (token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${token}`)
    }
    const response = await fetchImpl(url, { headers, signal })
    if (!response.ok) {
      throw new Error(`地图图标资源请求失败：${response.status}`)
    }
    const svg = await response.text()
    signal?.throwIfAborted()
    if (!svg.trimStart().startsWith('<svg')) {
      throw new Error('地图图标资源不是合法 SVG')
    }
    const objectUrl = URL.createObjectURL(
      new Blob([svg], { type: 'image/svg+xml' }),
    )
    try {
      const image = await loadImage(objectUrl)
      signal?.throwIfAborted()
      const context = this.canvas.getContext('2d')
      if (!context) throw new Error('无法创建图标图集画布')
      context.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE)
      context.drawImage(image, 0, 0, ATLAS_SIZE, ATLAS_SIZE)
      this.currentGeneration += 1
      this.dirty = true
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }

  consumeDirty(): boolean {
    if (!this.dirty) return false
    this.dirty = false
    return true
  }

  cell(id: IconId): IconCell {
    return this.cells.get(id) ?? this.cells.get('tourism')!
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('地图图标 sprite 解码失败'))
    image.src = url
  })
}

function drawIcon(context: CanvasRenderingContext2D, id: IconId): void {
  const center = CELL / 2
  switch (id) {
    case 'hospital':
      roundedRect(context, 28, 28, 72, 72, 12)
      context.stroke()
      drawPlus(context, center, center, 36)
      break
    case 'pharmacy':
      context.beginPath()
      context.arc(center, center, 36, 0, Math.PI * 2)
      context.stroke()
      drawPlus(context, center, center, 30)
      break
    case 'transport':
      roundedRect(context, 34, 24, 60, 68, 10)
      context.stroke()
      context.fillRect(44, 36, 40, 22)
      context.beginPath()
      context.arc(48, 100, 6, 0, Math.PI * 2)
      context.arc(80, 100, 6, 0, Math.PI * 2)
      context.fill()
      break
    case 'fuel':
      roundedRect(context, 34, 28, 40, 70, 6)
      context.stroke()
      context.beginPath()
      context.moveTo(74, 42)
      context.lineTo(92, 42)
      context.lineTo(92, 88)
      context.quadraticCurveTo(92, 100, 80, 100)
      context.stroke()
      break
    case 'parking':
      context.font = '700 76px "Arial", sans-serif'
      context.textAlign = 'center'
      context.textBaseline = 'middle'
      context.fillText('P', center, center + 4)
      break
    case 'police':
      context.beginPath()
      context.moveTo(64, 24)
      context.lineTo(96, 38)
      context.lineTo(92, 82)
      context.quadraticCurveTo(88, 100, 64, 108)
      context.quadraticCurveTo(40, 100, 36, 82)
      context.lineTo(32, 38)
      context.closePath()
      context.stroke()
      break
    case 'water':
      context.beginPath()
      context.moveTo(64, 24)
      context.bezierCurveTo(44, 52, 34, 68, 34, 82)
      context.arc(64, 82, 30, Math.PI, 0, true)
      context.bezierCurveTo(94, 68, 84, 52, 64, 24)
      context.closePath()
      context.stroke()
      break
    case 'toilet':
      context.font = '700 42px "Arial", sans-serif'
      context.textAlign = 'center'
      context.textBaseline = 'middle'
      context.fillText('WC', center, center + 2)
      break
    case 'post':
      roundedRect(context, 26, 36, 76, 56, 6)
      context.stroke()
      context.beginPath()
      context.moveTo(28, 40)
      context.lineTo(64, 68)
      context.lineTo(100, 40)
      context.stroke()
      break
    case 'tourism':
      roundedRect(context, 24, 40, 80, 56, 8)
      context.stroke()
      context.beginPath()
      context.arc(64, 68, 18, 0, Math.PI * 2)
      context.stroke()
      context.fillRect(38, 32, 18, 10)
      break
    case 'eat':
      context.beginPath()
      context.moveTo(44, 28)
      context.lineTo(44, 56)
      context.moveTo(36, 28)
      context.lineTo(36, 52)
      context.moveTo(52, 28)
      context.lineTo(52, 52)
      context.moveTo(44, 56)
      context.lineTo(44, 104)
      context.stroke()
      context.beginPath()
      context.moveTo(84, 28)
      context.quadraticCurveTo(96, 48, 82, 66)
      context.lineTo(82, 104)
      context.stroke()
      break
    case 'hotel':
      context.beginPath()
      context.moveTo(26, 84)
      context.lineTo(102, 84)
      context.moveTo(30, 84)
      context.lineTo(30, 46)
      context.moveTo(30, 66)
      context.lineTo(100, 66)
      context.lineTo(100, 84)
      context.stroke()
      context.beginPath()
      context.arc(40, 54, 9, 0, Math.PI * 2)
      context.fill()
      break
    case 'bank':
      context.beginPath()
      context.moveTo(26, 48)
      context.lineTo(64, 26)
      context.lineTo(102, 48)
      context.closePath()
      context.stroke()
      for (let index = 0; index < 4; index += 1) {
        const x = 34 + index * 20
        context.beginPath()
        context.moveTo(x, 56)
        context.lineTo(x, 94)
        context.stroke()
      }
      context.beginPath()
      context.moveTo(26, 104)
      context.lineTo(102, 104)
      context.stroke()
      break
    case 'atm':
      context.font = '700 40px "Arial", sans-serif'
      context.textAlign = 'center'
      context.textBaseline = 'middle'
      context.fillText('ATM', center, center)
      break
    case 'shopping':
      roundedRect(context, 30, 48, 68, 54, 6)
      context.stroke()
      context.beginPath()
      context.arc(64, 48, 20, Math.PI, 0)
      context.stroke()
      break
    case 'aerodrome':
      context.fillStyle = '#ffffff'
      context.beginPath()
      context.moveTo(26, 68)
      context.lineTo(58, 60)
      context.lineTo(80, 26)
      context.lineTo(90, 29)
      context.lineTo(76, 58)
      context.lineTo(104, 54)
      context.lineTo(110, 62)
      context.lineTo(64, 78)
      context.lineTo(50, 104)
      context.lineTo(40, 103)
      context.lineTo(48, 76)
      context.closePath()
      context.fill()
      break
  }
}

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  context.beginPath()
  context.roundRect(x, y, width, height, radius)
}

function drawPlus(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
): void {
  context.beginPath()
  context.moveTo(x - size / 2, y)
  context.lineTo(x + size / 2, y)
  context.moveTo(x, y - size / 2)
  context.lineTo(x, y + size / 2)
  context.stroke()
}
