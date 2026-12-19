/**
 * 最小 WebGL2 矢量渲染器。
 *
 * 负责把 MVT 点/线/面画到 canvas，并在屏幕空间叠加本地字形标签；
 * sprite/图标与完整瓦片调度由后续模块接续。渲染发生在浏览器 GPU，
 * 不接收服务端栅格图。
 */

import { MapFonts } from '../text/map-fonts.ts'
import type { TerrainSurface } from '../core/terrain-surface.ts'
import { TerrainPass, TERRAIN_VERTEX, TERRAIN_FRAGMENT } from './terrain-pass.ts'
import type {
  VectorPoint,
  VectorTileLayer,
} from '../core/vector-tile.ts'
import { groupPolygonRings } from '../core/polygon-rings.ts'
import {
  normalizeStyleProfile,
  styleClearColor,
  styleFeatureColor,
  type MapStyleProfile,
  type MapTheme,
} from '../style/profiles.ts'
import {
  compareBaseLayerOrder,
  shouldRenderBaseGeometry,
} from '../style/feature-visibility.ts'
import {
  appendLineStroke,
  STROKE_FLOATS_PER_VERTEX,
} from '../style/line-geometry.ts'
import { lineWidthForFeature } from '../style/line-style.ts'
import { GlyphAtlas } from '../text/glyph-atlas.ts'
import type { LabelBox } from '../text/label-layout.ts'
import { labelScaleForAtlas } from '../text/label-measure.ts'
import {
  canLayOutGlyphsAlongPath,
  glyphsAlongLabelPath,
} from '../text/path-label.ts'
import {
  labelPalette,
  type LabelTone,
} from '../text/label-style.ts'
import { rotateAround } from '../text/label-rotation.ts'
import { IconAtlas } from '../icons/icon-atlas.ts'
import {
  iconDefinition,
  type IconBox,
} from '../icons/icon-catalog.ts'
import type {
  ResolvedHeatmapOptions,
  ScreenHeatmapPoint,
} from '../core/heatmap.ts'
import type { ScreenFillTriangle } from '../core/geo-fill.ts'
import type { PointOverlaySymbol } from '../core/point-overlay.ts'
import {
  coalesceDrawCommands,
  type DrawCommand,
} from './draw-batch.ts'
import earcut from 'earcut'

export type { MapTheme } from '../style/profiles.ts'

export interface RenderStats {
  drawCalls: number
  points: number
  lines: number
  polygons: number
}

export interface ScreenTransform {
  /** screenX = a * x + b * y + c */
  a: number
  b: number
  c: number
  /** screenY = d * x + e * y + f */
  d: number
  e: number
  f: number
}

export interface ScissorRect {
  x: number
  y: number
  width: number
  height: number
}

interface PreparedTile {
  layers: VectorTileLayer[]
  data: Float32Array
  commands: DrawCommand[]
  lineData: Float32Array
  lineDrawables: number
  buffer?: WebGLBuffer
  lineBuffer?: WebGLBuffer
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
in vec4 a_color;
uniform vec3 u_xform_x;
uniform vec3 u_xform_y;
uniform vec2 u_viewport;
out vec4 v_color;
out highp vec2 v_tile_position;
void main() {
  vec2 screen = vec2(
    dot(u_xform_x.xy, a_position) + u_xform_x.z,
    dot(u_xform_y.xy, a_position) + u_xform_y.z
  );
  vec2 ndc = vec2(
    screen.x / u_viewport.x * 2.0 - 1.0,
    1.0 - screen.y / u_viewport.y * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = 8.0;
  v_color = a_color;
  v_tile_position = a_position;
}`

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec4 v_color;
in highp vec2 v_tile_position;
uniform highp vec4 u_tile_clip;
out vec4 out_color;
void main() {
  if (u_tile_clip.x < u_tile_clip.z && (
    any(lessThan(v_tile_position, u_tile_clip.xy)) ||
    any(greaterThanEqual(v_tile_position, u_tile_clip.zw))
  )) discard;
  out_color = v_color;
}`

const LINE_VERTEX_SHADER = `#version 300 es
in vec2 a_position;
in vec4 a_color;
in vec2 a_normal;
in float a_half_width;
uniform vec3 u_xform_x;
uniform vec3 u_xform_y;
uniform vec2 u_viewport;
out vec4 v_color;
out highp vec2 v_tile_position;
void main() {
  vec2 screen = vec2(
    dot(u_xform_x.xy, a_position) + u_xform_x.z,
    dot(u_xform_y.xy, a_position) + u_xform_y.z
  );
  if (a_half_width > 0.0) {
    vec2 normal = vec2(
      dot(u_xform_x.xy, a_normal),
      dot(u_xform_y.xy, a_normal)
    );
    float normal_length = length(normal);
    if (normal_length > 0.000001) {
      screen += normal / normal_length * a_half_width;
    }
  }
  vec2 ndc = vec2(
    screen.x / u_viewport.x * 2.0 - 1.0,
    1.0 - screen.y / u_viewport.y * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_color = a_color;
  v_tile_position = a_position;
}`

const LINE_FRAGMENT_SHADER = FRAGMENT_SHADER

const TEXT_VERTEX_SHADER = `#version 300 es
in vec2 a_position;
in vec2 a_uv;
in float a_opacity;
uniform vec2 u_viewport;
out vec2 v_uv;
out float v_opacity;
void main() {
  vec2 ndc = vec2(
    a_position.x / u_viewport.x * 2.0 - 1.0,
    1.0 - a_position.y / u_viewport.y * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_uv = a_uv;
  v_opacity = a_opacity;
}`

const TEXT_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec2 v_uv;
in float v_opacity;
uniform sampler2D u_atlas;
uniform vec4 u_color;
uniform vec4 u_halo_color;
uniform vec2 u_halo_texel;
out vec4 out_color;
void main() {
  float text_coverage = texture(u_atlas, v_uv).a;
  float halo_coverage = 0.0;
  if (u_halo_color.a > 0.0) {
    halo_coverage = max(halo_coverage, texture(
      u_atlas, v_uv + vec2(u_halo_texel.x, 0.0)
    ).a);
    halo_coverage = max(halo_coverage, texture(
      u_atlas, v_uv - vec2(u_halo_texel.x, 0.0)
    ).a);
    halo_coverage = max(halo_coverage, texture(
      u_atlas, v_uv + vec2(0.0, u_halo_texel.y)
    ).a);
    halo_coverage = max(halo_coverage, texture(
      u_atlas, v_uv - vec2(0.0, u_halo_texel.y)
    ).a);
  }
  float text_alpha = text_coverage * u_color.a;
  float halo_alpha = halo_coverage * u_halo_color.a;
  float alpha = text_alpha + halo_alpha * (1.0 - text_alpha);
  if (alpha <= 0.001) discard;
  vec3 premultiplied = u_color.rgb * text_alpha
    + u_halo_color.rgb * halo_alpha * (1.0 - text_alpha);
  out_color = vec4(premultiplied / alpha, alpha * v_opacity);
}`

const HEAT_POINT_VERTEX_SHADER = `#version 300 es
in vec2 a_position;
in float a_weight;
uniform vec2 u_viewport;
uniform float u_pixel_ratio;
uniform float u_size;
out float v_weight;
void main() {
  vec2 ndc = vec2(
    a_position.x / u_viewport.x * 2.0 - 1.0,
    1.0 - a_position.y / u_viewport.y * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = u_size * u_pixel_ratio;
  v_weight = a_weight;
}`

const HEAT_POINT_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in float v_weight;
out vec4 out_color;
void main() {
  float distance = length(gl_PointCoord - vec2(0.5));
  float falloff = smoothstep(0.5, 0.0, distance);
  out_color = vec4(1.0, 1.0, 1.0, falloff * v_weight);
}`

const HEAT_COLOR_VERTEX_SHADER = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`

const HEAT_COLOR_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_density;
uniform float u_intensity;
uniform float u_max_opacity;
out vec4 out_color;
vec3 ramp(float value) {
  vec3 blue = vec3(0.10, 0.32, 0.92);
  vec3 green = vec3(0.10, 0.78, 0.48);
  vec3 yellow = vec3(0.95, 0.86, 0.20);
  vec3 orange = vec3(0.98, 0.52, 0.12);
  vec3 red = vec3(0.93, 0.16, 0.16);
  if (value < 0.25) return mix(blue, green, value / 0.25);
  if (value < 0.5) return mix(green, yellow, (value - 0.25) / 0.25);
  if (value < 0.75) return mix(yellow, orange, (value - 0.5) / 0.25);
  return mix(orange, red, (value - 0.75) / 0.25);
}
void main() {
  float density = clamp(texture(u_density, v_uv).a * u_intensity, 0.0, 1.0);
  float alpha = smoothstep(0.01, 0.38, density) * u_max_opacity;
  if (alpha <= 0.002) discard;
  out_color = vec4(ramp(density), alpha);
}`

const FLOATS_PER_VERTEX = 6
const TILE_EXTENT = 4096
/** 同时提交但尚未完成的帧上限，避免无 VSYNC 环境下 GPU 队列无限积压。 */
const MAX_FRAMES_IN_FLIGHT = 16
const MIN_GLYPH_RASTER_RATIO = 2
const CIRCLE_SEGMENTS = 14
const SEARCH_POINT_COLOR = [47 / 255, 143 / 255, 1, 0.95] as const
const SEARCH_HALO_COLOR = [1, 1, 1, 0.95] as const
const SEARCH_ACTIVE_COLOR = [1, 209 / 255, 102 / 255, 0.92] as const
const SEARCH_POINT_RADIUS = 7
const SEARCH_HALO_RADIUS = 9
const SEARCH_ACTIVE_INNER_RADIUS = 13
const SEARCH_ACTIVE_OUTER_RADIUS = 16
const POINT_STROKE_WIDTH = 1.5
const POINT_STROKE_COLOR = [1, 1, 1, 0.95] as const

export class WebGL2Renderer {
  private terrain?: TerrainPass
  private readonly fonts = new MapFonts()
  private readonly canvas: HTMLCanvasElement
  private readonly gl: WebGL2RenderingContext
  private readonly program: WebGLProgram
  private readonly buffer: WebGLBuffer
  private readonly lineProgram: WebGLProgram
  private readonly lineBuffer: WebGLBuffer
  private readonly textProgram: WebGLProgram
  private readonly textBuffer: WebGLBuffer
  private readonly textTexture: WebGLTexture
  private readonly iconTexture: WebGLTexture
  private readonly heatPointProgram: WebGLProgram
  private readonly heatColorProgram: WebGLProgram
  private readonly heatBuffer: WebGLBuffer
  private readonly xformX: WebGLUniformLocation
  private readonly xformY: WebGLUniformLocation
  private readonly viewportUniform: WebGLUniformLocation
  private readonly tileClip: WebGLUniformLocation
  private readonly lineXformX: WebGLUniformLocation
  private readonly lineXformY: WebGLUniformLocation
  private readonly lineViewport: WebGLUniformLocation
  private readonly lineTileClip: WebGLUniformLocation
  private readonly textViewport: WebGLUniformLocation
  private readonly textColor: WebGLUniformLocation
  private readonly textHaloColor: WebGLUniformLocation
  private readonly textHaloTexel: WebGLUniformLocation
  private readonly textSampler: WebGLUniformLocation
  private readonly maxPreparedTiles: number
  private readonly overlay: boolean
  private readonly heatViewport: WebGLUniformLocation
  private readonly heatPixelRatio: WebGLUniformLocation
  private readonly heatSize: WebGLUniformLocation
  private readonly heatDensity: WebGLUniformLocation
  private readonly heatIntensity: WebGLUniformLocation
  private readonly heatMaxOpacity: WebGLUniformLocation
  private theme: MapTheme = 'light'
  private styleProfile: MapStyleProfile = 'default'
  private readonly layouts = new Map<WebGLProgram, WebGLVertexArrayObject>()
  private readonly prepared = new Map<string, PreparedTile>()
  private fences: WebGLSync[] = []
  private prepareBudget = Number.POSITIVE_INFINITY
  private prepareCooldownMs = 0
  private prepareBlockedUntil = 0
  private stats: RenderStats = { drawCalls: 0, points: 0, lines: 0, polygons: 0 }
  private atlas: GlyphAtlas
  private readonly iconAtlas = new IconAtlas()
  private iconTextureReady = false
  private heatFramebuffer: WebGLFramebuffer | null = null
  private heatTexture: WebGLTexture | null = null
  private heatWidth = 0
  private heatHeight = 0
  private atlasPixelRatio = 1
  private atlasTextureReady = false
  private labelCount = 0
  private iconCount = 0
  private profile = {
    prepareCount: 0,
    maxPrepareMs: 0,
    prepareSamples: [] as Array<{ key: string; ms: number }>,
    maxUploadMs: 0,
    buffersCreated: 0,
    buffersDeleted: 0,
    uploadSamples: [] as Array<{
      key: string
      ms: number
      bytes: number
      commands: number
    }>,
  }

  constructor(
    canvas: HTMLCanvasElement,
    options: {
      preserveDrawingBuffer?: boolean
      styleProfile?: MapStyleProfile
      maxPreparedTiles?: number
      overlay?: boolean
      antialias?: boolean
      pixelRatio?: number
    } = {},
  ) {
    const gl = canvas.getContext('webgl2', {
      alpha: options.overlay ?? false,
      antialias: options.antialias ?? true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
    })
    if (!gl) throw new Error('当前浏览器不支持 WebGL2')
    this.canvas = canvas
    this.gl = gl
    const initialPixelRatio = Math.max(0.5, options.pixelRatio ?? 1)
    const initialGlyphRatio = glyphRasterRatio(initialPixelRatio)
    this.atlas = new GlyphAtlas(initialGlyphRatio, this.fonts)
    this.atlasPixelRatio = initialGlyphRatio
    this.styleProfile = normalizeStyleProfile(options.styleProfile)
    this.maxPreparedTiles = Math.max(8, options.maxPreparedTiles ?? 256)
    this.overlay = options.overlay ?? false
    this.program = createProgram(gl)
    this.buffer = createBuffer(gl)
    this.lineProgram = createProgram(
      gl,
      LINE_VERTEX_SHADER,
      LINE_FRAGMENT_SHADER,
    )
    this.lineBuffer = createBuffer(gl)
    this.textProgram = createProgram(
      gl,
      TEXT_VERTEX_SHADER,
      TEXT_FRAGMENT_SHADER,
    )
    this.textBuffer = createBuffer(gl)
    this.textTexture = createTexture(gl)
    this.iconTexture = createTexture(gl)
    this.heatPointProgram = createProgram(
      gl,
      HEAT_POINT_VERTEX_SHADER,
      HEAT_POINT_FRAGMENT_SHADER,
    )
    this.heatColorProgram = createProgram(
      gl,
      HEAT_COLOR_VERTEX_SHADER,
      HEAT_COLOR_FRAGMENT_SHADER,
    )
    this.heatBuffer = createBuffer(gl)
    this.xformX = requireUniform(gl, this.program, 'u_xform_x')
    this.xformY = requireUniform(gl, this.program, 'u_xform_y')
    this.viewportUniform = requireUniform(gl, this.program, 'u_viewport')
    this.tileClip = requireUniform(gl, this.program, 'u_tile_clip')
    this.lineXformX = requireUniform(gl, this.lineProgram, 'u_xform_x')
    this.lineXformY = requireUniform(gl, this.lineProgram, 'u_xform_y')
    this.lineViewport = requireUniform(gl, this.lineProgram, 'u_viewport')
    this.lineTileClip = requireUniform(gl, this.lineProgram, 'u_tile_clip')
    this.textViewport = requireUniform(gl, this.textProgram, 'u_viewport')
    this.textColor = requireUniform(gl, this.textProgram, 'u_color')
    this.textHaloColor = requireUniform(
      gl, this.textProgram, 'u_halo_color',
    )
    this.textHaloTexel = requireUniform(
      gl, this.textProgram, 'u_halo_texel',
    )
    this.textSampler = requireUniform(gl, this.textProgram, 'u_atlas')
    this.heatViewport = requireUniform(
      gl, this.heatPointProgram, 'u_viewport',
    )
    this.heatPixelRatio = requireUniform(
      gl, this.heatPointProgram, 'u_pixel_ratio',
    )
    this.heatSize = requireUniform(gl, this.heatPointProgram, 'u_size')
    this.heatDensity = requireUniform(
      gl, this.heatColorProgram, 'u_density',
    )
    this.heatIntensity = requireUniform(
      gl, this.heatColorProgram, 'u_intensity',
    )
    this.heatMaxOpacity = requireUniform(
      gl, this.heatColorProgram, 'u_max_opacity',
    )
    gl.useProgram(this.program)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    // WebGL2 自动使用固定图元重启索引，enable 不接受该枚举。
  }

  resize(width: number, height: number, pixelRatio = 1, sizeElement = true): void {
    const w = Math.max(1, Math.round(width * pixelRatio))
    const h = Math.max(1, Math.round(height * pixelRatio))
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    if (sizeElement) {
      this.canvas.style.width = `${width}px`
      this.canvas.style.height = `${height}px`
    }
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    const glyphRatio = glyphRasterRatio(pixelRatio)
    if (Math.abs(glyphRatio - this.atlasPixelRatio) > 0.001) {
      this.atlas = new GlyphAtlas(glyphRatio, this.fonts)
      this.atlasPixelRatio = glyphRatio
      this.atlasTextureReady = false
    }
  }

  measureLabel(text: string, scale = 1): number {
    return this.atlas.measure(text)
      * labelScaleForAtlas(scale, this.atlas.fontSizeCss)
  }

  getLabelLineHeight(): number {
    return this.atlas.lineHeightCss
      * labelScaleForAtlas(1, this.atlas.fontSizeCss)
  }

  render(layers: VectorTileLayer[]): RenderStats {
    const viewport = {
      width: this.canvas.width,
      height: this.canvas.height,
    }
    this.clear()
    return this.renderTile(layers, {
      a: viewport.width / TILE_EXTENT,
      b: 0,
      c: 0,
      d: 0,
      e: viewport.height / TILE_EXTENT,
      f: 0,
    }, viewport)
  }

  /**
   * 绘制本地搜索结果点：蓝点 + 白描边，当前结果额外绘制金色光环。
   *
   * 坐标由 `VectorMap` 用当前相机投影为 CSS 屏幕坐标；该路径不读取
   * 服务端栅格，也不依赖 MapLibre 覆盖层。
   */
  renderSearchHighlights(
    points: readonly { x: number; y: number; active: boolean }[],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    if (points.length === 0) return 0
    const data: number[] = []
    for (const point of points) {
      if (point.active) {
        pushRing(
          data,
          point.x,
          point.y,
          SEARCH_ACTIVE_INNER_RADIUS,
          SEARCH_ACTIVE_OUTER_RADIUS,
          SEARCH_ACTIVE_COLOR,
        )
      }
      pushCircle(
        data,
        point.x,
        point.y,
        SEARCH_HALO_RADIUS,
        SEARCH_HALO_COLOR,
      )
      pushCircle(
        data,
        point.x,
        point.y,
        SEARCH_POINT_RADIUS,
        SEARCH_POINT_COLOR,
      )
    }
    const gl = this.gl
    gl.disable(gl.SCISSOR_TEST)
    this.useLayout(this.program)
    gl.uniform3f(this.xformX, 1, 0, 0)
    gl.uniform3f(this.xformY, 0, 1, 0)
    gl.uniform2f(this.viewportUniform, viewport.width, viewport.height)
    uploadPrepared(gl, this.buffer, this.program, new Float32Array(data))
    gl.drawArrays(
      DRAW_TRIANGLES,
      0,
      data.length / FLOATS_PER_VERTEX,
    )
    return points.length
  }

  /**
   * 绘制任意颜色的屏幕空间面三角形（CII/CRI 等本地覆盖层）。
   *
   * 三角形由 `buildScreenFillTriangles` 在浏览器内生成，服务端不参与
   * 栅格化；所有三角形合并为一次绘制调用。
   */
  renderGeoFills(
    triangles: readonly ScreenFillTriangle[],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    if (triangles.length === 0) return 0
    const data: number[] = []
    for (const triangle of triangles) {
      const [r, g, b, a] = triangle.color
      for (const point of triangle.points) {
        data.push(point[0], point[1], r, g, b, a)
      }
    }
    const gl = this.gl
    gl.disable(gl.SCISSOR_TEST)
    this.useLayout(this.program)
    gl.uniform3f(this.xformX, 1, 0, 0)
    gl.uniform3f(this.xformY, 0, 1, 0)
    gl.uniform2f(this.viewportUniform, viewport.width, viewport.height)
    uploadPrepared(gl, this.buffer, this.program, new Float32Array(data))
    gl.drawArrays(
      DRAW_TRIANGLES,
      0,
      data.length / FLOATS_PER_VERTEX,
    )
    return triangles.length
  }

  /**
   * 绘制业务点位与聚合圆，白描边在浏览器内合成。
   *
   * `symbols` 已由相机投影和聚类，渲染器不感知业务属性，也不发起请求。
   */
  renderPointOverlays(
    symbols: readonly PointOverlaySymbol[],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    if (symbols.length === 0) return 0
    const data: number[] = []
    for (const symbol of symbols) {
      pushCircle(
        data,
        symbol.x,
        symbol.y,
        symbol.radius + POINT_STROKE_WIDTH,
        POINT_STROKE_COLOR,
      )
      pushCircle(
        data,
        symbol.x,
        symbol.y,
        symbol.radius,
        symbol.color,
      )
    }
    const gl = this.gl
    gl.disable(gl.SCISSOR_TEST)
    this.useLayout(this.program)
    gl.uniform3f(this.xformX, 1, 0, 0)
    gl.uniform3f(this.xformY, 0, 1, 0)
    gl.uniform2f(this.viewportUniform, viewport.width, viewport.height)
    uploadPrepared(gl, this.buffer, this.program, new Float32Array(data))
    gl.drawArrays(
      DRAW_TRIANGLES,
      0,
      data.length / FLOATS_PER_VERTEX,
    )
    return symbols.length
  }

  clear(): void {
    const gl = this.gl
    const color = this.overlay
      ? [0, 0, 0, 0] as const
      : styleClearColor(this.styleProfile, this.theme)
    gl.clearColor(color[0], color[1], color[2], color[3])
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  beginFrame(
    prepareBudget = Number.POSITIVE_INFINITY,
    prepareCooldownMs = 0,
  ): void {
    this.prepareBudget = prepareBudget
    this.prepareCooldownMs = Math.max(0, prepareCooldownMs)
    if (this.prepareCooldownMs === 0) this.prepareBlockedUntil = 0
  }

  tryAcquireFrame(): boolean {
    this.pruneFences()
    return this.fences.length < MAX_FRAMES_IN_FLIGHT
  }

  markFrameSubmitted(): void {
    const fence = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    if (!fence) return
    this.fences.push(fence)
    this.gl.flush()
  }

  /** 等待 GPU 完成已提交命令，仅用于性能基准与故障诊断。 */
  waitForGpu(): void {
    const pixel = new Uint8Array(4)
    this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixel)
  }

  hasPrepared(key: string): boolean {
    return this.prepared.has(key)
  }

  /** 在绘制前准备瓦片几何，使调用方可以保留已绘制的回退瓦片。 */
  prepareTile(key: string, layers: VectorTileLayer[], zoom: number): boolean {
    return this.prepareCached(key, layers, zoom) !== null
  }

  /** 当底图图层可见性变化时丢弃按旧图层集合生成的 GPU 缓冲。 */
  invalidatePrepared(): void {
    this.clearPrepared()
  }

  setTheme(theme: MapTheme): void {
    this.theme = theme
    this.clearPrepared()
  }

  setStyleProfile(profile: MapStyleProfile): void {
    this.styleProfile = normalizeStyleProfile(profile)
    this.clearPrepared()
  }

  renderTerrain(surface: TerrainSurface | null): void {
    if (!surface) {
      this.terrain?.destroy()
      this.terrain = undefined
      return
    }
    const gl = this.gl
    this.terrain ??= new TerrainPass(gl, createProgram(gl, TERRAIN_VERTEX, TERRAIN_FRAGMENT), createTexture(gl))
    this.terrain.draw(surface)
  }

  /** 属性启用状态属于 VAO。道路缓存淘汰后，不能让文本或热力图继续引用它。 */
  private useLayout(program: WebGLProgram): void {
    const gl = this.gl
    let vao = this.layouts.get(program)
    if (!vao) {
      const created = gl.createVertexArray()
      if (!created) throw new Error('无法分配顶点属性布局')
      this.layouts.set(program, created)
      vao = created
    }
    gl.useProgram(program)
    gl.bindVertexArray(vao)
  }

  private bufferFor(tile: PreparedTile, kind: 'buffer' | 'lineBuffer', cached: boolean): WebGLBuffer {
    if (cached && tile[kind]) return tile[kind]
    const gl = this.gl
    const buffer = cached ? createBuffer(gl) : this[kind]
    if (cached) {
      tile[kind] = buffer
      this.profile.buffersCreated++
    }
    const data = kind === 'buffer' ? tile.data : tile.lineData
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW)
    return buffer
  }

  private uploadTile(prepared: PreparedTile, cacheKey?: string) {
    const uploadStarted = performance.now()
    const base = prepared.data.length ? this.bufferFor(prepared, 'buffer', !!cacheKey) : null
    const lines = prepared.lineData.length ? this.bufferFor(prepared, 'lineBuffer', !!cacheKey) : null
    const uploadMs = performance.now() - uploadStarted
    this.profile.maxUploadMs = Math.max(this.profile.maxUploadMs, uploadMs)
    if (uploadMs > 20 && this.profile.uploadSamples.length < 20) {
      this.profile.uploadSamples.push({
        key: cacheKey ?? 'uncached',
        ms: uploadMs,
        bytes: prepared.data.byteLength + prepared.lineData.byteLength,
        commands: prepared.commands.length + (prepared.lineData.length > 0 ? 1 : 0),
      })
    }
    return { base, lines }
  }

  private drawGeometry(
    tile: PreparedTile,
    transform: ScreenTransform,
    viewport: { width: number; height: number },
    buffers: { base: WebGLBuffer | null; lines: WebGLBuffer | null },
    tileClip?: readonly [number, number, number, number],
  ): RenderStats {
    const gl = this.gl
    const stats = { drawCalls: tile.commands.length, points: 0, lines: 0, polygons: 0 }
    if (buffers.base) {
      this.useLayout(this.program)
      gl.uniform3f(this.xformX, transform.a, transform.b, transform.c)
      gl.uniform3f(this.xformY, transform.d, transform.e, transform.f)
      gl.uniform2f(this.viewportUniform, viewport.width, viewport.height)
      bindPrepared(gl, buffers.base, this.program)
      if (tileClip) gl.uniform4f(this.tileClip, ...tileClip)
      for (const command of tile.commands) {
        gl.drawArrays(command.mode, command.first, command.count)
        if (command.kind === 'point') stats.points += command.count
        if (command.kind === 'polygon') stats.polygons += command.drawables
      }
      if (tileClip) gl.uniform4f(this.tileClip, 0, 0, 0, 0)
    }
    if (buffers.lines) {
      this.useLayout(this.lineProgram)
      gl.uniform3f(this.lineXformX, transform.a, transform.b, transform.c)
      gl.uniform3f(this.lineXformY, transform.d, transform.e, transform.f)
      gl.uniform2f(this.lineViewport, viewport.width, viewport.height)
      bindLinePrepared(gl, buffers.lines, this.lineProgram)
      if (tileClip) gl.uniform4f(this.lineTileClip, ...tileClip)
      gl.drawArrays(DRAW_TRIANGLES, 0, tile.lineData.length / STROKE_FLOATS_PER_VERTEX)
      if (tileClip) gl.uniform4f(this.lineTileClip, 0, 0, 0, 0)
      stats.drawCalls++
      stats.lines = tile.lineDrawables
    }
    return stats
  }

  renderTile(
    layers: VectorTileLayer[],
    transform: ScreenTransform,
    viewport = { width: this.canvas.width, height: this.canvas.height },
    clip?: ScissorRect,
    cacheKey?: string,
    zoom = 0,
    tileClip?: readonly [minX: number, minY: number, maxX: number, maxY: number],
  ): RenderStats {
    const gl = this.gl
    const prepared = cacheKey
      ? this.prepareCached(cacheKey, layers, zoom)
      : prepareTile(layers, this.theme, this.styleProfile, zoom)
    if (!prepared || (!prepared.data.length && !prepared.lineData.length)) {
      return { drawCalls: 0, points: 0, lines: 0, polygons: 0 }
    }
    if (clip) {
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(clip.x, clip.y, clip.width, clip.height)
    } else {
      gl.disable(gl.SCISSOR_TEST)
    }
    try {
      const buffers = this.uploadTile(prepared, cacheKey)
      this.stats = this.drawGeometry(prepared, transform, viewport, buffers, tileClip)
      return this.stats
    } finally {
      gl.disable(gl.SCISSOR_TEST)
    }
  }

  /**
   * 在底图之上叠加 GPU 热力图：点位半径累积到半分辨率离屏纹理，
   * 再用统一色带着色。点位只在浏览器内处理，不上传服务端。
   */
  renderHeatmap(
    points: readonly ScreenHeatmapPoint[],
    options: ResolvedHeatmapOptions,
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    if (points.length === 0) return 0
    const gl = this.gl
    gl.disable(gl.SCISSOR_TEST)
    this.ensureHeatmapTarget(options.resolution)
    const data = new Float32Array(points.length * 3)
    for (let index = 0; index < points.length; index += 1) {
      data[index * 3] = points[index].x
      data[index * 3 + 1] = points[index].y
      data[index * 3 + 2] = points[index].weight
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.heatFramebuffer)
    gl.viewport(0, 0, this.heatWidth, this.heatHeight)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    this.useLayout(this.heatPointProgram)
    gl.uniform2f(this.heatViewport, viewport.width, viewport.height)
    gl.uniform1f(
      this.heatPixelRatio,
      this.canvas.width / Math.max(1, viewport.width),
    )
    gl.uniform1f(this.heatSize, options.radius * 2)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.heatBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW)
    const position = gl.getAttribLocation(
      this.heatPointProgram,
      'a_position',
    )
    const weight = gl.getAttribLocation(this.heatPointProgram, 'a_weight')
    gl.enableVertexAttribArray(position)
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 3 * 4, 0)
    gl.enableVertexAttribArray(weight)
    gl.vertexAttribPointer(weight, 1, gl.FLOAT, false, 3 * 4, 2 * 4)
    gl.drawArrays(gl.POINTS, 0, points.length)
    gl.disableVertexAttribArray(weight)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    this.useLayout(this.heatColorProgram)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.heatTexture)
    gl.uniform1i(this.heatDensity, 0)
    gl.uniform1f(this.heatIntensity, options.intensity)
    gl.uniform1f(this.heatMaxOpacity, options.maxOpacity)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.DYNAMIC_DRAW,
    )
    const screen = gl.getAttribLocation(this.heatColorProgram, 'a_position')
    gl.enableVertexAttribArray(screen)
    gl.vertexAttribPointer(screen, 2, gl.FLOAT, false, 2 * 4, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    return points.length
  }

  /**
   * 绘制 POI 图标：类别色圆底一次 draw call，白色象形符号一次
   * draw call。图标来自内置图集，不请求 sprite CDN。
   */
  renderIcons(
    icons: readonly IconBox[],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    this.iconCount = icons.length
    if (icons.length === 0) return 0
    const gl = this.gl
    const dark = this.theme === 'dark'
    const halo: readonly [number, number, number, number] = dark
      ? [0.04, 0.07, 0.11, 0.92]
      : [1, 1, 1, 0.95]
    const solid: number[] = []
    for (const icon of icons) {
      const centerX = icon.left + icon.size / 2
      const centerY = icon.top + icon.size / 2
      const opacity = icon.opacity ?? 1
      pushCircle(solid, centerX, centerY, icon.size / 2 + 1.5, [halo[0], halo[1], halo[2], halo[3] * opacity])
      const definition = iconDefinition(icon.icon)
      pushCircle(solid, centerX, centerY, icon.size / 2, [
        definition.color[0],
        definition.color[1],
        definition.color[2],
        opacity,
      ])
    }
    this.useLayout(this.program)
    gl.uniform3f(this.xformX, 1, 0, 0)
    gl.uniform3f(this.xformY, 0, 1, 0)
    gl.uniform2f(this.viewportUniform, viewport.width, viewport.height)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array(solid),
      gl.DYNAMIC_DRAW,
    )
    configureVertexAttributes(gl, this.program)
    gl.drawArrays(DRAW_TRIANGLES, 0, icons.length * 2 * CIRCLE_SEGMENTS * 3)

    const quads: number[] = []
    for (const icon of icons) {
      const glyphSize = icon.size * 0.64
      const left = icon.left + (icon.size - glyphSize) / 2
      const top = icon.top + (icon.size - glyphSize) / 2
      const cell = this.iconAtlas.cell(icon.icon)
      pushTextQuad(
        quads,
        left,
        top,
        glyphSize,
        glyphSize,
        cell.u0,
        cell.v0,
        cell.u1,
        cell.v1,
        icon.opacity,
      )
    }
    this.useLayout(this.textProgram)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.textBuffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array(quads),
      gl.DYNAMIC_DRAW,
    )
    configureTextAttributes(gl, this.textProgram)
    gl.uniform2f(this.textViewport, viewport.width, viewport.height)
    gl.uniform4f(this.textColor, 1, 1, 1, 1)
    gl.uniform4f(this.textHaloColor, 0, 0, 0, 0)
    gl.uniform2f(this.textHaloTexel, 0, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.iconTexture)
    gl.uniform1i(this.textSampler, 0)
    if (this.iconAtlas.consumeDirty() || !this.iconTextureReady) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        this.iconAtlas.canvas,
      )
      this.iconTextureReady = true
    }
    gl.drawArrays(DRAW_TRIANGLES, 0, icons.length * 6)
    return 2
  }

  renderLabels(
    labels: readonly LabelBox[],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    this.labelCount = labels.length
    if (labels.length === 0) return 0
    const groups = new Map<LabelTone, LabelBox[]>()
    for (const label of labels) {
      const tone = label.tone ?? 'city'
      const group = groups.get(tone) ?? []
      group.push(label)
      groups.set(tone, group)
    }
    let drawCalls = 0
    for (const [tone, group] of groups) {
      const palette = labelPalette(tone, this.theme)
      if (this.drawLabelGlyphs(
        group,
        palette.text,
        viewport,
        palette.halo,
      )) {
        drawCalls += 1
      }
    }
    return drawCalls
  }

  /**
   * 绘制无底板文字，用于聚合点计数等覆盖层。
   *
   * 与 `renderLabels` 共用字形图集和排版，不增加额外纹理或绘制通道。
   */
  renderOverlayLabels(
    labels: readonly LabelBox[],
    color: readonly [number, number, number, number],
    viewport = { width: this.canvas.width, height: this.canvas.height },
  ): number {
    if (labels.length === 0) return 0
    return this.drawLabelGlyphs(labels, color, viewport) ? 1 : 0
  }

  private drawLabelGlyphs(
    labels: readonly LabelBox[],
    color: readonly [number, number, number, number],
    viewport: { width: number; height: number },
    haloColor: readonly [number, number, number, number] | null = null,
  ): boolean {
    const glyphs = this.buildGlyphVertices(labels)
    if (glyphs.vertices.length === 0) return false
    const gl = this.gl
    this.useLayout(this.textProgram)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.textBuffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array(glyphs.vertices),
      gl.DYNAMIC_DRAW,
    )
    configureTextAttributes(gl, this.textProgram)
    gl.uniform2f(this.textViewport, viewport.width, viewport.height)
    gl.uniform4f(
      this.textColor,
      color[0],
      color[1],
      color[2],
      color[3],
    )
    const halo = haloColor ?? [0, 0, 0, 0] as const
    gl.uniform4f(
      this.textHaloColor,
      halo[0],
      halo[1],
      halo[2],
      halo[3],
    )
    gl.uniform2f(
      this.textHaloTexel,
      this.atlas.uvPerCssPixel,
      this.atlas.uvPerCssPixel,
    )
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.textTexture)
    gl.uniform1i(this.textSampler, 0)
    if (this.atlas.consumeDirty() || !this.atlasTextureReady) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        this.atlas.canvas,
      )
      this.atlasTextureReady = true
    }
    gl.drawArrays(DRAW_TRIANGLES, 0, glyphs.count * 6)
    return true
  }

  private buildGlyphVertices(labels: readonly LabelBox[]): {
    vertices: number[]
    count: number
  } {
    const vertices: number[] = []
    let count = 0
    for (let attempt = 0; attempt < 2; attempt += 1) {
      vertices.length = 0
      count = 0
      const generation = this.atlas.generation
      const ratio = this.atlas.pixelRatio
      for (const label of labels) {
        const scale = labelScaleForAtlas(
          label.scale,
          this.atlas.fontSizeCss,
        )
        const center: readonly [number, number] = [
          label.left + label.width / 2,
          label.top + label.height / 2,
        ]
        const ascent = this.atlas.ascentCss * scale
        const descent = this.atlas.descentCss * scale
        const baseline = center[1] + (ascent - descent) / 2
        const textTop = baseline - ascent
        if (label.path && label.path.length >= 2
          && canLayOutGlyphsAlongPath(label.text)) {
          const curvedCount = this.appendCurvedLabelGlyphs(
            vertices,
            label,
            scale,
            ascent,
            descent,
            ratio,
          )
          if (curvedCount !== null) {
            count += curvedCount
            continue
          }
        }
        const run = this.atlas.run(label.text)
        if (run) {
          pushTextQuad(
            vertices,
            label.left + run.offsetX / ratio * scale,
            textTop + run.offsetY / ratio * scale,
            run.width / ratio * scale,
            run.height / ratio * scale,
            run.u0,
            run.v0,
            run.u1,
            run.v1,
            label.opacity,
            center,
            label.rotation,
          )
          count += 1
          continue
        }
        for (const placement of this.atlas.layout(label.text)) {
          const glyph = this.atlas.glyph(placement.char)
          pushTextQuad(
            vertices,
            label.left + placement.x / ratio * scale
              + glyph.offsetX / ratio * scale,
            textTop + glyph.offsetY / ratio * scale,
            glyph.width / ratio * scale,
            glyph.height / ratio * scale,
            glyph.u0,
            glyph.v0,
            glyph.u1,
            glyph.v1,
            label.opacity,
            center,
            label.rotation,
          )
          count += 1
        }
      }
      if (generation === this.atlas.generation) break
    }
    return { vertices, count }
  }

  private appendCurvedLabelGlyphs(
    vertices: number[],
    label: LabelBox,
    scale: number,
    ascent: number,
    descent: number,
    ratio: number,
  ): number | null {
    const path = label.path
    if (!path || path.length < 2) return null
    const placements = this.atlas.layout(label.text)
    const glyphs = placements.map((placement) =>
      this.atlas.glyph(placement.char))
    const centers = placements.map((placement, index) =>
      placement.x / ratio * scale
        + glyphs[index].advance / ratio * scale / 2)
    const anchors = glyphsAlongLabelPath(path, centers, label.width)
    if (anchors.length !== placements.length) return null
    for (let index = 0; index < placements.length; index += 1) {
      const glyph = glyphs[index]
      const anchor = anchors[index]
      const halfAdvance = glyph.advance / ratio * scale / 2
      pushTextQuad(
        vertices,
        anchor.x + (glyph.offsetX / ratio * scale) - halfAdvance,
        anchor.y - (ascent + descent) / 2
          + glyph.offsetY / ratio * scale,
        glyph.width / ratio * scale,
        glyph.height / ratio * scale,
        glyph.u0,
        glyph.v0,
        glyph.u1,
        glyph.v1,
        label.opacity,
        [anchor.x, anchor.y],
        anchor.angle,
      )
    }
    return placements.length
  }

  getStats(): RenderStats {
    return { ...this.stats }
  }

  getProfile(): {
    prepareCount: number
    maxPrepareMs: number
    prepareSamples: Array<{ key: string; ms: number }>
    maxUploadMs: number
    labelCount: number
    iconCount: number
    buffersCreated: number
    buffersDeleted: number
    preparedTiles: number
    bufferedTiles: number
    uploadSamples: Array<{
      key: string
      ms: number
      bytes: number
      commands: number
    }>
  } {
    return {
      ...this.profile,
      labelCount: this.labelCount,
      iconCount: this.iconCount,
      preparedTiles: this.prepared.size,
      bufferedTiles: [...this.prepared.values()]
        .filter((tile) => Boolean(tile.buffer || tile.lineBuffer)).length,
      prepareSamples: this.profile.prepareSamples.map((row) => ({ ...row })),
      uploadSamples: this.profile.uploadSamples.map((row) => ({ ...row })),
    }
  }

  async loadIconSprite(
    url: string,
    token: string | null = null,
    fetchImpl = fetch,
    headers?: HeadersInit,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.iconAtlas.loadSprite(url, token, fetchImpl, headers, signal)
    this.iconTextureReady = false
  }

  async loadGlyphFonts(
    manifestUrl: string,
    fontBaseUrl: string,
    token: string | null = null,
    fetchImpl = fetch,
    headers?: HeadersInit,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.fonts.load(manifestUrl, fontBaseUrl, token, fetchImpl, headers, signal)
    this.atlas.refreshFonts()
    this.atlasTextureReady = false
  }

  destroy(): void {
    this.fonts.destroy()
    this.renderTerrain(null)
    for (const vao of this.layouts.values()) this.gl.deleteVertexArray(vao)
    this.layouts.clear()
    this.clearPrepared()
    for (const fence of this.fences) this.gl.deleteSync(fence)
    this.fences = []
    this.gl.deleteBuffer(this.buffer)
    this.gl.deleteBuffer(this.lineBuffer)
    this.gl.deleteBuffer(this.textBuffer)
    this.gl.deleteTexture(this.textTexture)
    this.gl.deleteTexture(this.iconTexture)
    if (this.heatTexture) this.gl.deleteTexture(this.heatTexture)
    if (this.heatFramebuffer) this.gl.deleteFramebuffer(this.heatFramebuffer)
    this.gl.deleteBuffer(this.heatBuffer)
    this.gl.deleteProgram(this.program)
    this.gl.deleteProgram(this.lineProgram)
    this.gl.deleteProgram(this.textProgram)
    this.gl.deleteProgram(this.heatPointProgram)
    this.gl.deleteProgram(this.heatColorProgram)
  }

  private prepareCached(
    key: string,
    layers: VectorTileLayer[],
    zoom: number,
  ): PreparedTile | null {
    const cached = this.prepared.get(key)
    if (cached && cached.layers === layers) return cached
    if (
      this.prepareBudget <= 0
      || performance.now() < this.prepareBlockedUntil
    ) {
      return null
    }
    if (Number.isFinite(this.prepareBudget)) this.prepareBudget -= 1
    const prepareStarted = performance.now()
    const prepared = prepareTile(layers, this.theme, this.styleProfile, zoom)
    const prepareMs = performance.now() - prepareStarted
    this.prepareBlockedUntil = this.prepareCooldownMs > 0
      ? performance.now() + this.prepareCooldownMs
      : 0
    this.profile.prepareCount += 1
    this.profile.maxPrepareMs = Math.max(
      this.profile.maxPrepareMs,
      prepareMs,
    )
    if (prepareMs > 20 && this.profile.prepareSamples.length < 20) {
      this.profile.prepareSamples.push({ key, ms: prepareMs })
    }
    const entry: PreparedTile = { ...prepared, layers }
    if (cached) this.discardPrepared(key)
    this.prepared.set(key, entry)
    while (this.prepared.size > this.maxPreparedTiles) {
      const oldest = this.prepared.keys().next().value
      if (oldest === undefined) break
      this.discardPrepared(oldest)
    }
    return entry
  }

  private clearPrepared(): void {
    for (const key of this.prepared.keys()) this.discardPrepared(key)
  }

  private discardPrepared(key: string): void {
    const prepared = this.prepared.get(key)
    if (prepared?.buffer) {
      this.gl.deleteBuffer(prepared.buffer)
      this.profile.buffersDeleted += 1
    }
    if (prepared?.lineBuffer) {
      this.gl.deleteBuffer(prepared.lineBuffer)
      this.profile.buffersDeleted += 1
    }
    this.prepared.delete(key)
  }

  private ensureHeatmapTarget(resolution: number): void {
    const gl = this.gl
    const width = Math.max(1, Math.round(this.canvas.width * resolution))
    const height = Math.max(1, Math.round(this.canvas.height * resolution))
    if (this.heatFramebuffer && width === this.heatWidth
      && height === this.heatHeight) {
      return
    }
    if (this.heatTexture) gl.deleteTexture(this.heatTexture)
    if (this.heatFramebuffer) gl.deleteFramebuffer(this.heatFramebuffer)
    const texture = gl.createTexture()
    const framebuffer = gl.createFramebuffer()
    if (!texture || !framebuffer) {
      throw new Error('无法创建热力图离屏目标')
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, null,
    )
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    )
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteTexture(texture)
      gl.deleteFramebuffer(framebuffer)
      throw new Error(`热力图离屏目标不完整：${status}`)
    }
    this.heatTexture = texture
    this.heatFramebuffer = framebuffer
    this.heatWidth = width
    this.heatHeight = height
  }

  private pruneFences(): void {
    const gl = this.gl
    while (this.fences.length > 0) {
      const fence = this.fences[0]
      const status = gl.clientWaitSync(fence, 0, 0)
      if (status === gl.TIMEOUT_EXPIRED) return
      gl.deleteSync(fence)
      this.fences.shift()
    }
  }
}

const DRAW_POINTS = 0
const DRAW_TRIANGLES = 4

function glyphRasterRatio(canvasPixelRatio: number): number {
  return Math.max(MIN_GLYPH_RASTER_RATIO, canvasPixelRatio)
}

function prepareTile(
  layers: VectorTileLayer[],
  theme: MapTheme,
  styleProfile: MapStyleProfile,
  zoom: number,
): PreparedTile {
  const data: number[] = []
  const lineData: number[] = []
  const commands: DrawCommand[] = []
  let lineDrawables = 0
  const orderedLayers = [...layers].sort((left, right) =>
    compareBaseLayerOrder(left.name, right.name))
  for (const layer of orderedLayers) {
    const scale = TILE_EXTENT / layer.extent
    for (const feature of layer.features) {
      const geometry = feature.geometry
      if (!geometry.length) continue
      if (!shouldRenderBaseGeometry(layer.name, feature, zoom)) continue
      const color = styleFeatureColor(
        layer.name,
        feature,
        styleProfile,
        theme,
        zoom,
      )
      if (feature.type === 'line') {
        const width = lineWidthForFeature(layer.name, feature.properties, zoom)
        lineDrawables += appendLineGeometry(
          lineData,
          geometry,
          scale,
          width,
          color,
        )
        continue
      }
      appendBaseGeometry(data, commands, feature, scale, color)
    }
  }
  return {
    layers,
    data: new Float32Array(data),
    commands: coalesceDrawCommands(commands),
    lineData: new Float32Array(lineData),
    lineDrawables,
  }
}

function appendLineGeometry(
  output: number[],
  geometry: VectorPoint[][],
  scale: number,
  width: number,
  color: readonly [number, number, number, number],
): number {
  let drawables = 0
  for (const ring of geometry) {
    if (ring.length < 2) continue
    const scaled = ring.map((point) =>
      [point[0] * scale, point[1] * scale] as const)
    const triangles = appendLineStroke(output, scaled, width, color)
    if (triangles > 0) drawables += 1
  }
  return drawables
}

function appendBaseGeometry(
  data: number[],
  commands: DrawCommand[],
  feature: VectorTileLayer['features'][number],
  scale: number,
  color: readonly [number, number, number, number],
): void {
  if (feature.type === 'point') {
    appendPointGeometry(data, commands, feature.geometry, scale, color)
    return
  }
  if (feature.type !== 'polygon') return
  for (const polygon of groupPolygonRings(feature.geometry)) {
    const before = data.length
    appendTriangulated(polygon, scale, color, data)
    const count = (data.length - before) / FLOATS_PER_VERTEX
    if (count === 0) continue
    commands.push({
      mode: DRAW_TRIANGLES,
      first: before / FLOATS_PER_VERTEX,
      count,
      kind: 'polygon',
      drawables: 1,
    })
  }
}

function appendPointGeometry(
  data: number[],
  commands: DrawCommand[],
  geometry: VectorPoint[][],
  scale: number,
  color: readonly [number, number, number, number],
): void {
  const first = data.length / FLOATS_PER_VERTEX
  for (const part of geometry) {
    for (const point of part) {
      data.push(
        point[0] * scale,
        point[1] * scale,
        color[0],
        color[1],
        color[2],
        color[3],
      )
    }
  }
  const count = data.length / FLOATS_PER_VERTEX - first
  if (count === 0) return
  commands.push({
    mode: DRAW_POINTS,
    first,
    count,
    kind: 'point',
    drawables: 1,
  })
}

function uploadPrepared(
  gl: WebGL2RenderingContext,
  buffer: WebGLBuffer,
  program: WebGLProgram,
  data: Float32Array,
): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW)
  configureVertexAttributes(gl, program)
}

function bindPrepared(
  gl: WebGL2RenderingContext,
  buffer: WebGLBuffer,
  program: WebGLProgram,
): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  configureVertexAttributes(gl, program)
}

function bindLinePrepared(
  gl: WebGL2RenderingContext,
  buffer: WebGLBuffer,
  program: WebGLProgram,
): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  configureLineAttributes(gl, program)
}

function configureVertexAttributes(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
): void {
  const position = gl.getAttribLocation(program, 'a_position')
  const color = gl.getAttribLocation(program, 'a_color')
  gl.enableVertexAttribArray(position)
  gl.vertexAttribPointer(
    position,
    2,
    gl.FLOAT,
    false,
    FLOATS_PER_VERTEX * 4,
    0,
  )
  gl.enableVertexAttribArray(color)
  gl.vertexAttribPointer(
    color,
    4,
    gl.FLOAT,
    false,
    FLOATS_PER_VERTEX * 4,
    2 * 4,
  )
}

function configureLineAttributes(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
): void {
  const stride = STROKE_FLOATS_PER_VERTEX * 4
  const position = gl.getAttribLocation(program, 'a_position')
  const color = gl.getAttribLocation(program, 'a_color')
  const normal = gl.getAttribLocation(program, 'a_normal')
  const halfWidth = gl.getAttribLocation(program, 'a_half_width')
  gl.enableVertexAttribArray(position)
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, stride, 0)
  gl.enableVertexAttribArray(color)
  gl.vertexAttribPointer(color, 4, gl.FLOAT, false, stride, 2 * 4)
  gl.enableVertexAttribArray(normal)
  gl.vertexAttribPointer(normal, 2, gl.FLOAT, false, stride, 6 * 4)
  gl.enableVertexAttribArray(halfWidth)
  gl.vertexAttribPointer(halfWidth, 1, gl.FLOAT, false, stride, 8 * 4)
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource = VERTEX_SHADER,
  fragmentSource = FRAGMENT_SHADER,
): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!program) throw new Error('无法创建 WebGL program')
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`WebGL program 链接失败：${gl.getProgramInfoLog(program)}`)
  }
  return program
}

function createTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const texture = gl.createTexture()
  if (!texture) throw new Error('无法创建 WebGL 纹理')
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([255, 255, 255, 0]),
  )
  return texture
}

function configureTextAttributes(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
): void {
  const position = gl.getAttribLocation(program, 'a_position')
  const uv = gl.getAttribLocation(program, 'a_uv')
  const opacity = gl.getAttribLocation(program, 'a_opacity')
  const stride = 5 * Float32Array.BYTES_PER_ELEMENT
  gl.enableVertexAttribArray(position)
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, stride, 0)
  gl.enableVertexAttribArray(uv)
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, stride, 2 * Float32Array.BYTES_PER_ELEMENT)
  gl.enableVertexAttribArray(opacity)
  gl.vertexAttribPointer(opacity, 1, gl.FLOAT, false, stride, 4 * Float32Array.BYTES_PER_ELEMENT)
}

function pushCircle(
  output: number[],
  centerX: number,
  centerY: number,
  radius: number,
  color: readonly [number, number, number, number],
): void {
  const [r, g, b, a] = color
  for (let index = 0; index < CIRCLE_SEGMENTS; index += 1) {
    const angle0 = (index / CIRCLE_SEGMENTS) * Math.PI * 2
    const angle1 = ((index + 1) / CIRCLE_SEGMENTS) * Math.PI * 2
    output.push(
      centerX, centerY, r, g, b, a,
      centerX + Math.cos(angle0) * radius,
      centerY + Math.sin(angle0) * radius,
      r, g, b, a,
      centerX + Math.cos(angle1) * radius,
      centerY + Math.sin(angle1) * radius,
      r, g, b, a,
    )
  }
}

function pushRing(
  output: number[],
  centerX: number,
  centerY: number,
  innerRadius: number,
  outerRadius: number,
  color: readonly [number, number, number, number],
): void {
  const [r, g, b, a] = color
  for (let index = 0; index < CIRCLE_SEGMENTS; index += 1) {
    const angle0 = (index / CIRCLE_SEGMENTS) * Math.PI * 2
    const angle1 = ((index + 1) / CIRCLE_SEGMENTS) * Math.PI * 2
    const inner0 = [
      centerX + Math.cos(angle0) * innerRadius,
      centerY + Math.sin(angle0) * innerRadius,
    ]
    const inner1 = [
      centerX + Math.cos(angle1) * innerRadius,
      centerY + Math.sin(angle1) * innerRadius,
    ]
    const outer0 = [
      centerX + Math.cos(angle0) * outerRadius,
      centerY + Math.sin(angle0) * outerRadius,
    ]
    const outer1 = [
      centerX + Math.cos(angle1) * outerRadius,
      centerY + Math.sin(angle1) * outerRadius,
    ]
    output.push(
      inner0[0], inner0[1], r, g, b, a,
      inner1[0], inner1[1], r, g, b, a,
      outer1[0], outer1[1], r, g, b, a,
      inner0[0], inner0[1], r, g, b, a,
      outer1[0], outer1[1], r, g, b, a,
      outer0[0], outer0[1], r, g, b, a,
    )
  }
}

function pushTextQuad(
  output: number[],
  x: number,
  y: number,
  width: number,
  height: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  opacity = 1,
  center?: readonly [number, number],
  rotation = 0,
): void {
  const right = x + width
  const bottom = y + height
  const rotate = (point: readonly [number, number]) =>
    center ? rotateAround(point, center, rotation) : point
  const topLeft = rotate([x, y])
  const topRight = rotate([right, y])
  const bottomLeft = rotate([x, bottom])
  const bottomRight = rotate([right, bottom])
  output.push(
    topLeft[0], topLeft[1], u0, v0, opacity,
    topRight[0], topRight[1], u1, v0, opacity,
    bottomLeft[0], bottomLeft[1], u0, v1, opacity,
    bottomLeft[0], bottomLeft[1], u0, v1, opacity,
    topRight[0], topRight[1], u1, v0, opacity,
    bottomRight[0], bottomRight[1], u1, v1, opacity,
  )
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('无法创建 WebGL shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`WebGL shader 编译失败：${message}`)
  }
  return shader
}

function createBuffer(gl: WebGL2RenderingContext): WebGLBuffer {
  const buffer = gl.createBuffer()
  if (!buffer) throw new Error('无法创建 WebGL buffer')
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  return buffer
}

function appendTriangulated(
  rings: VectorPoint[][],
  scale: number,
  color: readonly [number, number, number, number],
  output: number[],
): void {
  const vertices: number[] = []
  const holeIndices: number[] = []
  for (const ring of rings) {
    if (vertices.length > 0) holeIndices.push(vertices.length / 2)
    for (const point of ring) {
      vertices.push(point[0] * scale, point[1] * scale)
    }
  }
  const indices = earcut(vertices, holeIndices, 2)
  for (const index of indices) {
    output.push(
      vertices[index * 2],
      vertices[index * 2 + 1],
      color[0],
      color[1],
      color[2],
      color[3],
    )
  }
}

function requireUniform(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  name: string,
): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name)
  if (!location) throw new Error(`WebGL uniform 不存在：${name}`)
  return location
}
