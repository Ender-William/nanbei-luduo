/**
 * 本地字形图集：把当前标签用到的字符绘制到离屏 canvas，再由渲染器
 * 一次性上传为纹理。字形完全在本机生成，不请求外部字体或 OSM 服务。
 */

export interface GlyphMetrics {
  char: string
  /** 图集归一化 UV；纹理上传不翻转，v=0 对应图集顶部。 */
  u0: number
  v0: number
  u1: number
  v1: number
  /** 字形四边形在设备像素中的尺寸。 */
  width: number
  height: number
  /** 前进宽度（设备像素）。 */
  advance: number
  /** 四边形相对笔位置的偏移（设备像素）。 */
  offsetX: number
  offsetY: number
}

export interface GlyphPlacement {
  readonly char: string
  /** 整串 shaping/kerning 后相对笔起点的设备像素位置。 */
  readonly x: number
}

export interface TextRunMetrics {
  text: string
  u0: number
  v0: number
  u1: number
  v1: number
  /** 整串纹理单元的设备像素尺寸。 */
  width: number
  height: number
  /** 浏览器 shaping 后的整串前进宽度（设备像素）。 */
  advance: number
  offsetX: number
  offsetY: number
}

const ATLAS_SIZE = 2048
const FONT_SIZE_CSS = 17
const LINE_HEIGHT_RATIO = 1.35
const FONT_WEIGHT = 500
const MAX_TEXT_LAYOUTS = 2048
const MAX_TEXT_RUNS = 2048
const FALLBACK_FONT_STACK = '"Roboto Medium", "Droid Sans Fallback", "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif'
const remoteFontStackLoads = new Map<string, Promise<string>>()

export class GlyphAtlas {
  readonly canvas: HTMLCanvasElement
  readonly pixelRatio: number
  readonly fontSizeCss = FONT_SIZE_CSS
  readonly lineHeightCss = FONT_SIZE_CSS * LINE_HEIGHT_RATIO
  ascentCss = 0
  descentCss = 0
  private readonly context: CanvasRenderingContext2D
  private readonly fontDevice: number
  private fontAscent = 0
  private fontDescent = 0
  private readonly padding: number
  private rowHeight = 0
  private readonly glyphs = new Map<string, GlyphMetrics>()
  private readonly textLayouts = new Map<string, {
    width: number
    glyphs: readonly GlyphPlacement[]
  }>()
  private readonly textRuns = new Map<string, TextRunMetrics>()
  private cursorX = 0
  private cursorY = 0
  private dirty = true
  private generationValue = 0
  private fontStack = FALLBACK_FONT_STACK

  constructor(pixelRatio: number) {
    this.pixelRatio = Math.max(0.5, pixelRatio)
    this.fontDevice = Math.max(
      10,
      Math.round(FONT_SIZE_CSS * this.pixelRatio),
    )
    this.padding = Math.max(2, Math.ceil(this.fontDevice * 0.18))
    this.rowHeight = Math.ceil(this.fontDevice * 1.35) + this.padding * 2
    this.canvas = document.createElement('canvas')
    this.canvas.width = ATLAS_SIZE
    this.canvas.height = ATLAS_SIZE
    const context = this.canvas.getContext('2d')
    if (!context) throw new Error('无法创建字形图集画布')
    this.context = context
    this.context.textBaseline = 'alphabetic'
    this.context.textAlign = 'left'
    this.context.fillStyle = '#ffffff'
    this.applyFontStack(this.fontStack)
  }

  private applyFontStack(fontStack: string): void {
    this.fontStack = fontStack
    this.context.font = `${FONT_WEIGHT} ${this.fontDevice}px ${fontStack}`
    const lineMetrics = this.context.measureText('Hg')
    this.fontAscent = Math.max(
      1,
      lineMetrics.fontBoundingBoxAscent
        || lineMetrics.actualBoundingBoxAscent
        || this.fontDevice * 0.8,
    )
    this.fontDescent = Math.max(
      0,
      lineMetrics.fontBoundingBoxDescent
        || lineMetrics.actualBoundingBoxDescent
        || this.fontDevice * 0.2,
    )
    this.ascentCss = this.fontAscent / this.pixelRatio
    this.descentCss = this.fontDescent / this.pixelRatio
    this.rowHeight = Math.max(
      Math.ceil(this.fontAscent + this.fontDescent) + this.padding * 2,
      Math.ceil(this.fontDevice * 1.35) + this.padding * 2,
    )
  }

  /** 图集重置代数；只有重置会让旧 UV 失效。 */
  get generation(): number {
    return this.generationValue
  }

  /** 一个 CSS 像素对应的纹理 UV 距离。 */
  get uvPerCssPixel(): number {
    return this.pixelRatio / this.canvas.width
  }

  consumeDirty(): boolean {
    if (!this.dirty) return false
    this.dirty = false
    return true
  }

  /**
   * 加载 map-data 提供的 WOFF2 字体；浏览器仍负责字形栅格化。
   * 资源失败时保留系统字体栈，不阻塞地图首帧。
   */
  async loadRemoteFonts(
    manifestUrl: string,
    fontBaseUrl: string,
    token: string | null = null,
    fetchImpl = fetch,
  ): Promise<void> {
    const key = `${manifestUrl}|${fontBaseUrl}`
    let pending = remoteFontStackLoads.get(key)
    if (!pending) {
      pending = loadRemoteFontStack(manifestUrl, fontBaseUrl, token, fetchImpl)
      remoteFontStackLoads.set(key, pending)
      pending.catch(() => {
        if (remoteFontStackLoads.get(key) === pending) {
          remoteFontStackLoads.delete(key)
        }
      })
    }
    const fontStack = await pending
    await document.fonts.ready
    this.applyFontStack(fontStack)
    this.reset()
  }

  /** 以 CSS 像素测量浏览器 shaping 后的整段文本宽度。 */
  measure(text: string): number {
    return this.textLayout(text).width / this.pixelRatio
  }

  /**
   * 返回整串文本中每个 Unicode 字符的设备像素起点。
   *
   * 使用完整字符串测量，使后续字形 quad 与浏览器 kerning 后的总宽度一致；
   * 字符本身保持源文案大小写，不做隐式转换。
   */
  layout(text: string): readonly GlyphPlacement[] {
    return this.textLayout(text).glyphs
  }

  /**
   * 栅格化完整 shaping 后的标签字符串。
   *
   * 空字符串或超过图集宽度的极端文本返回 `null`，由上层降级，不越界写入。
   */
  run(text: string): TextRunMetrics | null {
    if (!text) return null
    const cached = this.textRuns.get(text)
    if (cached) return cached
    const advance = Math.max(1, this.textLayout(text).width)
    const width = Math.ceil(advance) + this.padding * 2
    if (width > ATLAS_SIZE) return null
    if (!this.prepareRunCell(width)) return this.run(text)
    this.context.fillText(
      text,
      this.cursorX + this.padding,
      this.cursorY + this.padding + this.fontAscent,
    )
    const run: TextRunMetrics = {
      text,
      u0: this.cursorX / ATLAS_SIZE,
      v0: this.cursorY / ATLAS_SIZE,
      u1: (this.cursorX + width) / ATLAS_SIZE,
      v1: (this.cursorY + this.rowHeight) / ATLAS_SIZE,
      width,
      height: this.rowHeight,
      advance,
      offsetX: -this.padding,
      offsetY: -this.padding,
    }
    this.textRuns.set(text, run)
    this.trimTextRuns()
    this.cursorX += width
    this.dirty = true
    return run
  }

  glyph(char: string): GlyphMetrics {
    const cached = this.glyphs.get(char)
    if (cached) return cached
    const metrics = this.context.measureText(char)
    const advance = Math.max(1, metrics.width)
    const width = Math.ceil(advance) + this.padding * 2
    if (this.cursorX + width > ATLAS_SIZE) {
      this.cursorX = 0
      this.cursorY += this.rowHeight
    }
    if (this.cursorY + this.rowHeight > ATLAS_SIZE) {
      this.reset()
      return this.glyph(char)
    }
    this.context.fillText(
      char,
      this.cursorX + this.padding,
      this.cursorY + this.padding + this.fontAscent,
    )
    const glyph: GlyphMetrics = {
      char,
      u0: this.cursorX / ATLAS_SIZE,
      v0: this.cursorY / ATLAS_SIZE,
      u1: (this.cursorX + width) / ATLAS_SIZE,
      v1: (this.cursorY + this.rowHeight) / ATLAS_SIZE,
      width,
      height: this.rowHeight,
      advance,
      offsetX: -this.padding,
      offsetY: -this.padding,
    }
    this.glyphs.set(char, glyph)
    this.cursorX += width
    this.dirty = true
    return glyph
  }

  private reset(): void {
    this.glyphs.clear()
    this.textLayouts.clear()
    this.textRuns.clear()
    this.context.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE)
    this.cursorX = 0
    this.cursorY = 0
    this.dirty = true
    this.generationValue += 1
  }

  private prepareRunCell(width: number): boolean {
    if (this.cursorX + width > ATLAS_SIZE) {
      this.cursorX = 0
      this.cursorY += this.rowHeight
    }
    if (this.cursorY + this.rowHeight <= ATLAS_SIZE) return true
    this.reset()
    return false
  }

  private trimTextRuns(): void {
    while (this.textRuns.size > MAX_TEXT_RUNS) {
      const oldest = this.textRuns.keys().next().value
      if (oldest === undefined) return
      this.textRuns.delete(oldest)
    }
  }

  private textLayout(text: string): {
    width: number
    glyphs: readonly GlyphPlacement[]
  } {
    const cached = this.textLayouts.get(text)
    if (cached) return cached
    const chars = Array.from(text)
    const suffixWidths = chars.map((_, index) =>
      this.context.measureText(chars.slice(index).join('')).width)
    const width = suffixWidths[0] ?? 0
    const glyphs = chars.map((char, index) => ({
      char,
      x: width - suffixWidths[index],
    }))
    const layout = { width, glyphs }
    this.textLayouts.set(text, layout)
    if (this.textLayouts.size > MAX_TEXT_LAYOUTS) {
      const oldest = this.textLayouts.keys().next().value
      if (oldest !== undefined) this.textLayouts.delete(oldest)
    }
    return layout
  }
}

async function loadRemoteFontStack(
  manifestUrl: string,
  fontBaseUrl: string,
  token: string | null,
  fetchImpl: typeof fetch,
): Promise<string> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  const response = await fetchImpl(manifestUrl, { headers })
  if (!response.ok) {
    throw new Error(`地图字体清单请求失败：${response.status}`)
  }
  const detail = await response.json() as {
    data?: FontManifest
    family?: string
    faces?: FontManifestFace[]
  }
  const manifest = detail.data ?? detail
  const family = String(manifest.family || '').trim()
  const faces = Array.isArray(manifest.faces) ? manifest.faces : []
  if (!family || faces.length === 0) {
    throw new Error('地图字体清单不完整')
  }
  for (const face of faces) {
    const file = String(face.file || '').trim()
    if (!/^[a-z0-9][a-z0-9.-]{0,127}\.woff2$/.test(file)) continue
    const fontResponse = await fetchImpl(
      `${fontBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(file)}`,
      { headers },
    )
    if (!fontResponse.ok) {
      throw new Error(`地图字体请求失败：${fontResponse.status}`)
    }
    const bytes = await fontResponse.arrayBuffer()
    const descriptors: FontFaceDescriptors = {
      weight: String(face.weight || 400),
      style: String(face.style || 'normal'),
    }
    if (face.unicode_range) descriptors.unicodeRange = face.unicode_range
    const font = new FontFace(family, bytes, descriptors)
    await font.load()
    document.fonts.add(font)
  }
  return `"${family.replace(/"/g, '')}", ${FALLBACK_FONT_STACK}`
}

interface FontManifestFace {
  file?: string
  weight?: number
  style?: string
  unicode_range?: string
}

interface FontManifest {
  family?: string
  faces?: FontManifestFace[]
}
