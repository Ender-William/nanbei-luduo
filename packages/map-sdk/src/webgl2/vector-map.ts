/**
 * 浏览器矢量地图运行时：相机、瓦片调度、MVT 解码与 WebGL2 绘制。
 *
 * 该模块只处理底图，不包含业务图层、标注或 provider 适配；业务覆盖层
 * 后续以独立图层接入。
 */

import { Camera, type ViewState, type Viewport } from '../core/camera.ts'
import { MapDataClient, type RegionManifest } from '../service/client.ts'
import { lonLatToWorld, type WorldRect } from '../core/mercator.ts'
import {
  planVectorTileCoverage,
  noDataMask,
  resolveVectorTileCoverage,
  tileLocalCoverage,
  type CoveredVectorTile,
  type VectorTileSource,
} from '../core/tile-coverage.ts'
import { coverageTriangles, noDataLabels, NO_DATA_TEXT } from './no-data.ts'
import { advanceSymbolOpacity, panSymbols, type SymbolFrame } from '../text/symbol-frame.ts'
import { TileDecoder } from '../core/tile-decoder.ts'
import {
  hitTestLayers,
  type VectorFeatureHit,
} from '../core/pick.ts'
import {
  isRetryableTileStatus,
  isVersionConflictTileStatus,
  TileRequestError,
  TileScheduler,
  TileVersionConflictError,
} from '../core/tile-scheduler.ts'
import { tileKey, packageTileUrl, type TileId } from '../core/tile.ts'
import {
  computePixelRatio,
  shouldEnableAntialias,
} from '../core/viewport.ts'
import {
  type VectorTileLayer,
} from '../core/vector-tile.ts'
import {
  WebGL2Renderer,
  type MapTheme,
  type RenderStats,
  type ScissorRect,
  type ScreenTransform,
} from './renderer.ts'
import { interactionPrepareCooldownMs } from './render-policy.ts'
import {
  normalizeStyleProfile,
  styleClearColor,
  type MapStyleProfile,
} from '../style/profiles.ts'
import {
  collectLabelCandidates,
  collectLineLabelCandidates,
} from '../text/label-candidates.ts'
import {
  labelScreenBounds,
  layoutLabels,
  type LabelBox,
  type LabelInput,
  type LayoutRect,
} from '../text/label-layout.ts'
import {
  collectIconCandidates,
  type IconBox,
  type IconCandidate,
} from '../icons/icon-catalog.ts'
import {
  layoutIcons,
  visibleIconLimit,
} from '../icons/icon-layout.ts'
import {
  clampWeight,
  MAX_HEATMAP_POINTS,
  resolveHeatmapOptions,
  type HeatmapOptions,
  type HeatmapPoint,
  type ScreenHeatmapPoint,
} from '../core/heatmap.ts'
import {
  projectSearchHighlights,
  type ProjectedSearchHighlight,
  type SearchHighlightPoint,
} from '../core/search-highlights.ts'
import {
  buildScreenFillTriangles,
  type GeoFillLayer,
  type ScreenFillTriangle,
} from '../core/geo-fill.ts'
import {
  buildNetworkTriangles,
  type NetworkEdge,
  type NetworkPoint,
} from '../core/network-overlay.ts'
import {
  estimateClusterExpansionZoom,
  hitTestPointOverlay as hitTestProjectedPoints,
  projectPointOverlay,
  type PointOverlayFeature,
  type PointOverlayOptions,
  type PointOverlaySymbol,
} from '../core/point-overlay.ts'

/** 交互结束后继续渲染的尾帧时长，保证拖动停止前的最后一帧不会丢失。 */
const RENDER_TAIL_MS = 250

export interface VectorMapOptions {
  canvas: HTMLCanvasElement
  baseUrl?: string
  token?: string | null
  initialView?: Partial<ViewState>
  fetchImpl?: typeof fetch
  maxTiles?: number
  maxConcurrent?: number
  maxCachedTiles?: number
  /** 渲染器中已准备几何/顶点缓冲的瓦片上限。 */
  maxPreparedTiles?: number
  /** 是否启用 MSAA；默认按预计画布像素自动选择，4K 级画布关闭。 */
  antialias?: boolean
  /** 透明覆盖画布：只渲染热力等覆盖层，不请求或绘制底图瓦片。 */
  overlay?: boolean
  interactive?: boolean
  theme?: MapTheme
  styleProfile?: MapStyleProfile
  /** 服务端 SVG sprite；加载失败时保留内置图标。 */
  spriteUrl?: string
  /** 服务端 WOFF2 字体清单与资源基址；失败时保留系统字体。 */
  fontManifestUrl?: string
  fontBaseUrl?: string
  onFeatureClick?: (hit: VectorFeatureHit | null) => void
  onViewChange?: (view: ViewState) => void
  /** Read-only metadata for attribution and host overlays after catalog discovery. */
  onCatalogChange?: (packages: readonly RegionManifest[]) => void
  onError?: (error: Error) => void
  onStatus?: (status: VectorMapStatus) => void
}

export interface VectorMapStatus {
  coverage: 'loading' | 'covered' | 'none' | 'error' | 'overlay'
  loadedTiles: number
  plannedTiles: number
  visibleTiles: number
  errors: number
}

const DEFAULT_VIEW: ViewState = {
  center: [7.42, 43.73],
  zoom: 12,
  bearing: 0,
  pitch: 0,
}
const TILE_EXTENT = 4096
const MAX_DEVICE_PIXEL_RATIO = 3
const MAX_SEARCH_HIGHLIGHTS = 500
const MAX_POINT_OVERLAY_POINTS = 5000
const MAX_VISIBLE_LABEL_CANDIDATES = 600
const MAX_VISIBLE_ICON_CANDIDATES = 1200
const MAX_VISIBLE_LABELS = 120
const MAX_VISIBLE_ICONS = 80
const WORLD_TILE_SIZE_PX = 256
const POINT_OVERLAY_MARGIN = 32
const CLUSTER_LABEL_COLOR = [1, 1, 1, 0.98] as const

export interface PointOverlayHit {
  group: string
  symbol: PointOverlaySymbol
  features: PointOverlayFeature[]
  expansionZoom: number | null
}

interface PointOverlayProjection {
  group: string
  features: PointOverlayFeature[]
  symbols: PointOverlaySymbol[]
}

export class VectorMap {
  private readonly canvas: HTMLCanvasElement
  private readonly renderer: WebGL2Renderer
  private readonly camera: Camera
  private readonly scheduler: TileScheduler
  private readonly decoder = new TileDecoder()
  private readonly baseUrl: string
  private readonly client: MapDataClient
  private catalogRequest?: AbortController
  private catalogState: 'loading' | 'ready' | 'error' = 'loading'
  private tileSources: readonly VectorTileSource[] = []
  private readonly token?: string | null
  private readonly fetchImpl: typeof fetch
  private readonly maxTiles: number
  private readonly maxCachedTiles: number
  private readonly interactive: boolean
  private readonly overlay: boolean
  private readonly previousTouchAction: string
  private theme: MapTheme
  private styleProfile: MapStyleProfile
  private heatmapPoints: HeatmapPoint[] = []
  private heatmapOptions = resolveHeatmapOptions()
  private searchHighlightPoints: SearchHighlightPoint[] = []
  private activeSearchHighlightId: string | null = null
  private readonly geoFillGroups = new Map<string, GeoFillLayer[]>()
  private readonly networkEdgeGroups = new Map<string, NetworkEdge[]>()
  private readonly networkPointGroups = new Map<string, NetworkPoint[]>()
  private readonly pointGroups = new Map<string, PointOverlayFeature[]>()
  private readonly pointOptions = new Map<string, PointOverlayOptions>()
  private pointProjections: PointOverlayProjection[] = []
  private pointProjectionDirty = true
  private readonly onFeatureClick?: (hit: VectorFeatureHit | null) => void
  private readonly onViewChange?: (view: ViewState) => void
  private readonly onCatalogChange?: VectorMapOptions['onCatalogChange']
  private versionConflictNotified = false
  private readonly onError?: (error: Error) => void
  private readonly onStatus?: (status: VectorMapStatus) => void
  private readonly layersByTile = new Map<string, VectorTileLayer[]>()
  private readonly pendingTiles = new Set<string>()
  private readonly failedTiles = new Set<string>()
  private readonly resizeObserver?: ResizeObserver
  private cssWidth = 1
  private cssHeight = 1
  private pixelRatio = 1
  private coverageMask: WorldRect[] | null = null
  private symbolFrame?: SymbolFrame
  private plannedTiles: CoveredVectorTile[] = []
  private drawnTiles: CoveredVectorTile[] = []
  private raf = 0
  private lastInteractionAt = Number.NEGATIVE_INFINITY
  private needsLoad = true
  private destroyed = false
  private stats: RenderStats = {
    drawCalls: 0,
    points: 0,
    lines: 0,
    polygons: 0,
  }
  private profile = {
    drawCount: 0,
    lastDrawMs: 0,
    maxDrawMs: 0,
    samples: [] as Array<{ at: number; ms: number }>,
    gaps: [] as number[],
    labelCount: 0,
    iconCount: 0,
    heatmapPoints: 0,
    searchHighlightCount: 0,
    geoFillTriangles: 0,
    networkTriangles: 0,
    pointOverlaySymbols: 0,
    pointOverlayClusters: 0,
    pointClusterLabels: 0,
  }
  private lastDrawAt = Number.NEGATIVE_INFINITY
  private pointer: { id: number; x: number; y: number } | null = null

  constructor(options: VectorMapOptions) {
    this.canvas = options.canvas
    this.client = new MapDataClient(options.baseUrl, options.fetchImpl)
    this.baseUrl = this.client.baseUrl
    this.token = options.token
    this.fetchImpl = this.client.fetchImpl
    this.maxTiles = options.maxTiles ?? 128
    this.maxCachedTiles = options.maxCachedTiles ?? 256
    this.interactive = options.interactive ?? true
    this.overlay = options.overlay ?? false
    this.previousTouchAction = this.canvas.style.touchAction
    this.theme = options.theme ?? 'light'
    this.styleProfile = normalizeStyleProfile(options.styleProfile)
    this.onFeatureClick = options.onFeatureClick
    this.onViewChange = options.onViewChange
    this.onCatalogChange = options.onCatalogChange
    this.onError = options.onError
    this.onStatus = options.onStatus
    const canvasRect = this.canvas.getBoundingClientRect()
    const cssWidth = Math.max(1, Math.round(canvasRect.width))
    const cssHeight = Math.max(1, Math.round(canvasRect.height))
    const deviceRatio = Math.min(
      MAX_DEVICE_PIXEL_RATIO,
      Math.max(1, globalThis.devicePixelRatio || 1),
    )
    this.renderer = new WebGL2Renderer(this.canvas, {
      styleProfile: this.styleProfile,
      maxPreparedTiles: options.maxPreparedTiles,
      overlay: this.overlay,
      antialias: options.antialias
        ?? shouldEnableAntialias(cssWidth, cssHeight, deviceRatio),
      pixelRatio: deviceRatio,
    })
    this.renderer.setTheme(this.theme)
    this.resize()
    if (!this.overlay || options.spriteUrl) {
      void this.renderer.loadIconSprite(
        options.spriteUrl ?? this.baseUrl + '/sprite/default-light.svg',
        this.token ?? null,
        this.fetchImpl,
      ).then(() => this.schedule()).catch((error: unknown) => {
        this.onError?.(error instanceof Error
          ? error
          : new Error(String(error)))
      })
    }
    if (!this.overlay || options.fontManifestUrl) {
      void this.renderer.loadGlyphFonts(
        options.fontManifestUrl ?? this.baseUrl + '/fonts/manifest.json',
        options.fontBaseUrl ?? this.baseUrl + '/fonts',
        this.token ?? null,
        this.fetchImpl,
      ).then(() => this.schedule()).catch((error: unknown) => {
        this.onError?.(error instanceof Error
          ? error
          : new Error(String(error)))
      })
    }
    this.camera = new Camera({
      ...DEFAULT_VIEW,
      ...options.initialView,
    })
    this.scheduler = new TileScheduler({
      baseUrl: this.baseUrl,
      style: 'default-light',
      maxConcurrent: options.maxConcurrent ?? 4,
    })
    if (this.interactive) {
      this.canvas.style.touchAction = 'none'
      this.installInput()
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.resize()
        this.needsLoad = true
        this.schedule()
      })
      this.resizeObserver.observe(this.canvas)
    }
    this.schedule()
    if (!this.overlay) this.discoverCatalog()
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }

  getView(): ViewState {
    return this.camera.getView()
  }

  setTheme(theme: MapTheme): void {
    this.theme = theme
    this.renderer.setTheme(theme)
    this.schedule()
  }

  setStyleProfile(profile: MapStyleProfile): void {
    this.styleProfile = normalizeStyleProfile(profile)
    this.renderer.setStyleProfile(this.styleProfile)
    this.schedule()
  }

  /** 设置浏览器内热力图点位；lon/lat 为 WGS84，渲染不上传服务端。 */
  setHeatmap(
    points: readonly HeatmapPoint[],
    options: HeatmapOptions = {},
  ): void {
    this.heatmapPoints = points
      .filter((point) =>
        Number.isFinite(point.lon)
        && Number.isFinite(point.lat)
        && point.lon >= -180 && point.lon <= 180
        && point.lat >= -85 && point.lat <= 85)
      .slice(0, MAX_HEATMAP_POINTS)
      .map((point) => ({ ...point }))
    this.heatmapOptions = resolveHeatmapOptions(options)
    this.schedule()
  }

  clearHeatmap(): void {
    if (this.heatmapPoints.length === 0) return
    this.heatmapPoints = []
    this.schedule()
  }

  /** 设置本地搜索结果覆盖点；lon/lat 为 WGS84，activeId 画金色光环。 */
  setSearchHighlights(
    points: readonly SearchHighlightPoint[],
    activeId: string | null = null,
  ): void {
    this.searchHighlightPoints = points
      .slice(0, MAX_SEARCH_HIGHLIGHTS)
      .map((point) => ({ ...point }))
    this.activeSearchHighlightId = activeId
    this.schedule()
  }

  clearSearchHighlights(): void {
    if (this.searchHighlightPoints.length === 0
      && this.activeSearchHighlightId === null) {
      return
    }
    this.searchHighlightPoints = []
    this.activeSearchHighlightId = null
    this.schedule()
  }

  /** 返回当前视口内的搜索结果投影点，供验收与调试读取。 */
  getSearchHighlights(): ProjectedSearchHighlight[] {
    return this.projectSearchHighlights()
  }

  /** 设置任意颜色的本地面填充层；CII/CRI 使用，不请求服务端栅格。 */
  setGeoFills(layers: readonly GeoFillLayer[]): void {
    this.setGeoFillGroup('default', layers)
  }

  /** 按组替换面填充，避免业务图层互相覆盖。 */
  setGeoFillGroup(group: string, layers: readonly GeoFillLayer[]): void {
    const next = layers
      .filter((layer) => layer.collection.features.length > 0)
      .map((layer) => ({
        collection: layer.collection,
        colorFor: layer.colorFor,
      }))
    if (next.length === 0) this.geoFillGroups.delete(group)
    else this.geoFillGroups.set(group, next)
    this.schedule()
  }

  clearGeoFills(): void {
    if (this.geoFillGroups.size === 0) return
    this.geoFillGroups.clear()
    this.schedule()
  }

  clearGeoFillGroup(group: string): void {
    if (!this.geoFillGroups.delete(group)) return
    this.schedule()
  }

  /** 返回当前视口内生成的填充三角形数，供验收与调试读取。 */
  getGeoFillTriangleCount(): number {
    return this.projectGeoFills().length
  }

  /** 设置时间轴等本地点/线网络；坐标 WGS84，样式在浏览器计算。 */
  setNetworkOverlay(
    edges: readonly NetworkEdge[],
    points: readonly NetworkPoint[],
  ): void {
    this.setNetworkOverlayGroup('default', edges, points)
  }

  /** 按组替换点线网络，避免时间流与标注互相覆盖。 */
  setNetworkOverlayGroup(
    group: string,
    edges: readonly NetworkEdge[],
    points: readonly NetworkPoint[],
  ): void {
    const nextEdges = edges.map((edge) => ({
      coordinates: edge.coordinates.map(
        (point) => [point[0], point[1]] as const,
      ),
      width: edge.width,
      color: edge.color,
    }))
    const nextPoints = points.map((point) => ({ ...point }))
    if (nextEdges.length === 0) this.networkEdgeGroups.delete(group)
    else this.networkEdgeGroups.set(group, nextEdges)
    if (nextPoints.length === 0) this.networkPointGroups.delete(group)
    else this.networkPointGroups.set(group, nextPoints)
    this.schedule()
  }

  clearNetworkOverlay(): void {
    if (this.networkEdgeGroups.size === 0
      && this.networkPointGroups.size === 0) return
    this.networkEdgeGroups.clear()
    this.networkPointGroups.clear()
    this.schedule()
  }

  clearNetworkOverlayGroup(group: string): void {
    const removed = this.networkEdgeGroups.delete(group)
      || this.networkPointGroups.delete(group)
    if (!removed) return
    this.schedule()
  }

  /** 返回当前视口内网络覆盖层生成的三角形数，供验收读取。 */
  getNetworkTriangleCount(): number {
    return this.projectNetworkOverlay().length
  }

  /**
   * 设置业务点位覆盖层；输入 WGS84，屏幕聚类在浏览器内完成。
   *
   * 同名分组替换原数据，传空数组即清除。点位属性只保存在当前页面
   * 内存中，不写入瓦片请求或供应商接口。
   */
  setPointOverlayGroup(
    group: string,
    features: readonly PointOverlayFeature[],
    options: PointOverlayOptions = {},
  ): void {
    const normalized = normalizePointFeatures(features)
    if (normalized.length === 0) this.pointGroups.delete(group)
    else this.pointGroups.set(group, normalized)
    this.pointOptions.set(group, { ...options })
    this.pointProjectionDirty = true
    this.schedule()
  }

  clearPointOverlayGroup(group: string): void {
    const removed = this.pointGroups.delete(group)
    this.pointOptions.delete(group)
    if (!removed) return
    this.pointProjectionDirty = true
    this.schedule()
  }

  /** 返回当前视口内点位与聚合符号总数，供验收读取。 */
  getPointOverlaySymbolCount(): number {
    return this.projectPointOverlays()
      .reduce((total, projection) => total + projection.symbols.length, 0)
  }

  /**
   * 在 CSS 屏幕坐标上命中点位或聚合簇。
   *
   * 返回原始业务要素，点击处理无需再次查询 MapLibre 或外部服务。
   */
  hitTestPointOverlay(x: number, y: number): PointOverlayHit | null {
    for (const projection of this.projectPointOverlays()) {
      const symbol = hitTestProjectedPoints(projection.symbols, x, y)
      if (!symbol) continue
      const options = this.pointOptions.get(projection.group) ?? {}
      return {
        group: projection.group,
        symbol,
        features: projection.features,
        expansionZoom: symbol.kind === 'cluster'
          ? estimateClusterExpansionZoom(
              symbol,
              projection.features,
              (zoom, lon, lat) => this.projectAround(
                symbol.lon,
                symbol.lat,
                zoom,
                lon,
                lat,
              ),
              options,
            )
          : null,
      }
    }
    return null
  }

  setView(patch: Partial<ViewState>): void {
    const before = this.camera.getView()
    this.camera.setView(patch)
    this.markViewChanged(before)
  }

  /** Discover all installed packages, preserving the camera during updates. */
  async refreshCatalog(): Promise<void> {
    if (this.overlay || this.destroyed) return
    this.catalogRequest?.abort()
    const request = new AbortController()
    this.catalogRequest = request
    try {
      const headers = this.token ? { Authorization: 'Bearer ' + this.token } : undefined
      const packages = await this.client.catalog({ signal: request.signal, headers })
      if (request.signal.aborted) return
      const sources = packages.map(p => ({ region: p.region_code, version: p.package_version,
        style: p.style_profile, bounds: p.bbox, minZoom: p.min_zoom, maxZoom: p.max_zoom }))
      if (JSON.stringify(sources) !== JSON.stringify(this.tileSources)) this.symbolFrame = undefined
      this.tileSources = sources
      this.catalogState = 'ready'
      const installed = new Set(packages.map(p => p.region_code))
      this.drawnTiles = this.drawnTiles.filter(row => row.source.region && installed.has(row.source.region))
      this.versionConflictNotified = false
      this.failedTiles.clear()
      this.requestRender()
      this.onCatalogChange?.(packages)
    } catch (error) {
      if (request.signal.aborted) return
      if (this.catalogState !== 'ready') this.catalogState = 'error'
      this.schedule()
      throw error
    }
  }

  private discoverCatalog(): void {
    void this.refreshCatalog().catch(error => this.onError?.(error))
  }

  panByPixels(dx: number, dy: number): void {
    const before = this.camera.getView()
    this.camera.panByPixels(dx, dy)
    this.markViewChanged(before)
  }

  zoomBy(delta: number): void {
    const before = this.camera.getView()
    this.camera.zoomBy(delta)
    this.markViewChanged(before)
  }

  private markViewChanged(before: ViewState): void {
    this.lastInteractionAt = performance.now()
    this.pointProjectionDirty = true
    const after = this.camera.getView()
    if (before.zoom !== after.zoom || before.bearing !== after.bearing
      || before.center[0] !== after.center[0] || before.center[1] !== after.center[1]) {
      this.needsLoad = true
      this.onViewChange?.(after)
    }
    this.schedule()
  }

  getStats(): RenderStats {
    return { ...this.stats }
  }

  /** 等待 GPU 完成当前帧，仅用于性能基准与故障诊断。 */
  waitForGpu(): void {
    this.renderer.waitForGpu()
  }

  /** 立即同步渲染一帧，仅供性能基准与故障诊断。 */
  renderNow(): void {
    this.draw()
  }

  getProfile(): {
    drawCount: number
    lastDrawMs: number
    maxDrawMs: number
    samples: Array<{ at: number; ms: number }>
    gaps: number[]
    labelCount: number
    iconCount: number
    heatmapPoints: number
    searchHighlightCount: number
    geoFillTriangles: number
    networkTriangles: number
    pointOverlaySymbols: number
    pointOverlayClusters: number
    pointClusterLabels: number
    renderer: ReturnType<WebGL2Renderer['getProfile']>
  } {
    return {
      ...this.profile,
      samples: this.profile.samples.map((sample) => ({ ...sample })),
      gaps: [...this.profile.gaps],
      renderer: this.renderer.getProfile(),
    }
  }

  resetProfile(): void {
    this.profile = {
      drawCount: 0,
      lastDrawMs: 0,
      maxDrawMs: 0,
      samples: [],
      gaps: [],
      labelCount: 0,
      iconCount: 0,
      heatmapPoints: 0,
      searchHighlightCount: 0,
      geoFillTriangles: 0,
      networkTriangles: 0,
      pointOverlaySymbols: 0,
      pointOverlayClusters: 0,
      pointClusterLabels: 0,
    }
    this.lastDrawAt = Number.NEGATIVE_INFINITY
  }

  getPlannedTileKeys(): string[] {
    return this.plannedTiles.map(({ tile }) => tileKey(tile))
  }

  /** 用经纬度拾取本地矢量要素；屏幕容差默认 8px。 */
  pick(lonLat: readonly [number, number], tolerancePx = 8): VectorFeatureHit | null {
    const viewport = this.viewport()
    const screen = this.camera.project(lonLat, viewport)
    const view = this.camera.getView()
    for (const row of this.drawnTiles) {
      const layers = this.layersByTile.get(row.key)
      if (!layers?.length) continue
      const transform = this.transformFor(row.tile, view)
      const local = invertTransform(transform, screen)
      if (!local || !this.tileOwnsPoint(row, local)) continue
      const determinant = Math.abs(
        transform.a * transform.e - transform.b * transform.d,
      )
      if (determinant < 1e-12) continue
      const tolerance = tolerancePx / Math.sqrt(determinant)
      const hit = hitTestLayers(layers, local, tolerance)
      if (hit) return hit
    }
    return null
  }

  requestRender(): void {
    this.needsLoad = true
    this.schedule()
  }

  destroy(): void {
    if (this.destroyed) return
    this.symbolFrame = undefined
    this.destroyed = true
    this.catalogRequest?.abort()
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.resizeObserver?.disconnect()
    this.releasePointerCapture()
    if (this.interactive) {
      this.uninstallInput()
      this.canvas.style.touchAction = this.previousTouchAction
    }
    this.scheduler.clear()
    this.decoder.destroy()
    this.layersByTile.clear()
    this.searchHighlightPoints = []
    this.geoFillGroups.clear()
    this.networkEdgeGroups.clear()
    this.networkPointGroups.clear()
    this.pointGroups.clear()
    this.pointOptions.clear()
    this.pointProjections = []
    this.renderer.destroy()
  }

  private schedule(): void {
    if (this.destroyed || this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      if (this.destroyed) return
      if (!this.renderer.tryAcquireFrame()) {
        this.schedule()
        return
      }
      if (this.needsLoad) {
        this.needsLoad = false
        this.loadVisibleTiles()
      }
      this.draw()
    })
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect()
    this.cssWidth = Math.max(1, Math.round(rect.width || this.canvas.clientWidth))
    this.cssHeight = Math.max(1, Math.round(rect.height || this.canvas.clientHeight))
    this.pixelRatio = computePixelRatio(
      this.cssWidth,
      this.cssHeight,
      Math.min(
        MAX_DEVICE_PIXEL_RATIO,
        Math.max(1, globalThis.devicePixelRatio || 1),
      ),
    )
    this.renderer.resize(this.cssWidth, this.cssHeight, this.pixelRatio)
    this.canvas.style.width = '100%'
    this.canvas.style.height = '100%'
    this.pointProjectionDirty = true
  }

  private loadVisibleTiles(): void {
    if (this.overlay) return
    this.coverageMask = noDataMask(this.camera.getView(), this.viewport(), this.tileSources)
    this.plannedTiles = planVectorTileCoverage(
      this.camera.getView(), this.viewport(), this.tileSources, this.maxTiles,
    )
    this.scheduler.cancelOutside(new Set(this.plannedTiles.map(row => row.key)))
    for (const row of this.plannedTiles) this.queueCoveredTile(row)
    this.reportStatus()
  }

  private queueCoveredTile({ key, tile, source }: CoveredVectorTile): void {
    if (this.layersByTile.has(key) || this.failedTiles.has(key) || this.pendingTiles.has(key)) return
    this.pendingTiles.add(key)
    this.scheduler.request(tile, (next, signal) => this.fetchTile(next, source, signal), key)
      .then(data => data.byteLength === 0 ? [] : this.decoder.decode(data))
      .then(layers => {
        if (this.destroyed) return
        this.layersByTile.set(key, layers)
        this.trimCache()
        this.schedule()
      }).catch((error: unknown) => {
        if (this.destroyed) return
        if (isAbort(error)) {
          if (this.plannedTiles.some(row => row.key === key)) this.requestRender()
          return
        }
        if (error instanceof TileVersionConflictError) {
          this.failedTiles.add(key)
          if (!this.versionConflictNotified) {
            this.versionConflictNotified = true
            this.discoverCatalog()
          }
          return
        }
        this.reportError(key, error)
      }).finally(() => this.pendingTiles.delete(key))
  }

  private async fetchTile(
    tile: TileId,
    source: VectorTileSource,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    const url = packageTileUrl(this.baseUrl, source.style, tile, source)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.mapbox-vector-tile',
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    const response = await this.fetchImpl(url, { signal, headers })
    if (response.status === 404) return new ArrayBuffer(0)
    if (isVersionConflictTileStatus(response.status)) {
      throw new TileVersionConflictError(
        `矢量瓦片地图包版本已更新（HTTP ${response.status}）`,
      )
    }
    if (!response.ok) {
      throw new TileRequestError(
        `矢量瓦片请求失败：${response.status}`,
        isRetryableTileStatus(response.status),
      )
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('application/vnd.mapbox-vector-tile')) {
      throw new TileRequestError(
        `服务端返回的不是矢量瓦片：${contentType || '未知'}`,
        false,
      )
    }
    return response.arrayBuffer()
  }

  private draw(): void {
    const started = performance.now()
    if (Number.isFinite(this.lastDrawAt)) {
      this.profile.gaps.push(started - this.lastDrawAt)
      if (this.profile.gaps.length > 4096) this.profile.gaps.shift()
    }
    this.lastDrawAt = started
    const interactionActive = performance.now() - this.lastInteractionAt
      < RENDER_TAIL_MS
    this.renderer.beginFrame(
      1,
      interactionPrepareCooldownMs(interactionActive),
    )
    const viewport = this.viewport()
    this.renderer.clear()
    const view = this.camera.getView()
    this.drawNoData(view, viewport)
    const total = this.drawBaseTiles(view, viewport)
    const geoFills = this.projectGeoFills()
    if (geoFills.length > 0) {
      this.renderer.renderGeoFills(geoFills, viewport)
    }
    const network = this.projectNetworkOverlay()
    if (network.length > 0) {
      this.renderer.renderGeoFills(network, viewport)
    }
    const heatmap = this.projectHeatmap()
    if (heatmap.length > 0) {
      this.renderer.renderHeatmap(heatmap, this.heatmapOptions, viewport)
    }
    const searchHighlights = this.projectSearchHighlights()
    if (searchHighlights.length > 0) {
      this.renderer.renderSearchHighlights(searchHighlights, viewport)
    }
    const visibleSymbols = this.overlay
      ? { labels: [], icons: [] }
      : this.layoutVisibleSymbols(view)
    const { labels, icons } = visibleSymbols
    if (icons.length > 0) {
      this.renderer.renderIcons(icons, viewport)
    }
    if (labels.length > 0) {
      this.renderer.renderLabels(labels, viewport)
    }
    const pointSymbols = this.projectPointOverlays()
      .flatMap((projection) => projection.symbols)
    if (pointSymbols.length > 0) {
      this.renderer.renderPointOverlays(pointSymbols, viewport)
    }
    const clusterLabels = this.clusterLabels()
    if (clusterLabels.length > 0) {
      this.renderer.renderOverlayLabels(
        clusterLabels,
        CLUSTER_LABEL_COLOR,
        viewport,
      )
    }
    this.stats = total
    this.profile.geoFillTriangles = geoFills.length
    this.profile.networkTriangles = network.length
    this.profile.heatmapPoints = heatmap.length
    this.profile.searchHighlightCount = searchHighlights.length
    this.profile.iconCount = icons.length
    this.profile.labelCount = labels.length
    this.profile.pointOverlaySymbols = pointSymbols.length
    this.profile.pointOverlayClusters = pointSymbols
      .filter((symbol) => symbol.kind === 'cluster').length
    this.profile.pointClusterLabels = clusterLabels.length
    const elapsed = performance.now() - started
    this.profile.drawCount += 1
    this.profile.lastDrawMs = elapsed
    this.profile.maxDrawMs = Math.max(this.profile.maxDrawMs, elapsed)
    if (elapsed > 50 && this.profile.samples.length < 20) {
      this.profile.samples.push({ at: performance.now(), ms: elapsed })
    }
    if (performance.now() - this.lastInteractionAt < RENDER_TAIL_MS) {
      this.schedule()
    }
    this.renderer.markFrameSubmitted()
    this.reportStatus()
  }

  private drawBaseTiles(view: ViewState, viewport: Viewport): RenderStats {
    const total = { drawCalls: 0, points: 0, lines: 0, polygons: 0 }
    if (this.overlay) return total
    for (const row of this.plannedTiles) {
      const layers = this.layersByTile.get(row.key)
      if (layers && !this.renderer.prepareTile(row.key, layers, row.tile.z)) this.schedule()
    }
    this.drawnTiles = resolveVectorTileCoverage(this.plannedTiles, this.drawnTiles,
      row => this.layersByTile.has(row.key) && this.renderer.hasPrepared(row.key))
    for (const row of this.drawnTiles) {
      const layers = this.layersByTile.get(row.key)
      if (!layers) continue
      const transform = this.transformFor(row.tile, view)
      for (const coverage of row.coverage) {
        const local = tileLocalCoverage(row.tile, coverage, TILE_EXTENT)
        const clip = this.clipFor(transform, local)
        if (!clip) continue
        const stats = this.renderer.renderTile(layers, transform, viewport, clip, row.key,
          row.tile.z, [local.minX, local.minY, local.maxX, local.maxY])
        total.drawCalls += stats.drawCalls
        total.points += stats.points
        total.lines += stats.lines
        total.polygons += stats.polygons
      }
    }
    return total
  }

  private transformFor(tile: TileId, view: ViewState): ScreenTransform {
    return tileScreenTransform(
      tile,
      view,
      { width: this.cssWidth, height: this.cssHeight },
    )
  }

  private layoutVisibleSymbols(
    view: ViewState,
  ): { labels: LabelBox[]; icons: IconBox[] } {
    if (!this.plannedTiles.length) {
      this.symbolFrame = undefined
      return { labels: [], icons: [] }
    }
    const viewport = this.viewport()
    const retained = panSymbols(this.symbolFrame, this.camera, viewport)
    const retainedPois = retained?.icons.filter(icon => icon.icon !== 'aerodrome') ?? []
    const retainedAirports = retained?.icons.filter(icon => icon.icon === 'aerodrome') ?? []
    const priorObstacles = [...retainedPois.map(iconRect), ...(retained?.labels ?? []).map(labelRect)]
    const candidates = this.collectVisibleIconCandidates(view)
    const iconLimit = visibleIconLimit(view.zoom)
    const aerodromeIcons = layoutIcons(
      candidates.filter((icon) => icon.icon === 'aerodrome'),
      { ...this.iconLayoutOptions(priorObstacles, iconLimit - retainedPois.length), retained: retainedAirports },
    )
    const reserved = aerodromeIcons.map(iconRect)
    const labels = this.layoutVisibleLabels(view, [...reserved, ...retainedPois.map(iconRect)], retained?.labels)
    const poiIcons = layoutIcons(
      candidates.filter((icon) => icon.icon !== 'aerodrome'),
      { ...this.iconLayoutOptions([
        ...reserved,
        ...labels.map(labelRect),
      ], Math.max(0, iconLimit - aerodromeIcons.length)), retained: retainedPois },
    )
    const icons = [...aerodromeIcons, ...poiIcons]
    this.symbolFrame = { labels, icons, view, viewport }
    if (advanceSymbolOpacity(this.symbolFrame, performance.now(), retained !== null)) this.schedule()
    return this.symbolFrame
  }

  private collectVisibleIconCandidates(view: ViewState): IconCandidate[] {
    const inputs: IconCandidate[] = []
    for (const row of this.drawnTiles) {
      const layers = this.layersByTile.get(row.key)
      if (!layers) continue
      const transform = this.transformFor(row.tile, view)
      inputs.push(...collectIconCandidates(
        layers,
        (point, extent) => {
          const scale = TILE_EXTENT / extent
          const x = point[0] * scale
          const y = point[1] * scale
          return {
            x: transform.a * x + transform.b * y + transform.c,
            y: transform.d * x + transform.e * y + transform.f,
          }
        },
        view.zoom,
      ).filter(icon => this.ownsScreenPoint(row, transform, icon))
        .map(icon => ({ ...icon, id: row.key + ':' + icon.id })))
      if (inputs.length >= MAX_VISIBLE_ICON_CANDIDATES) break
    }
    return inputs
  }

  private iconLayoutOptions(
    obstacles: readonly LayoutRect[],
    maxIcons = MAX_VISIBLE_ICONS,
  ): {
    viewportWidth: number
    viewportHeight: number
    allowPartial: boolean
    size: number
    maxIcons: number
    obstacles: readonly LayoutRect[]
  } {
    return {
      viewportWidth: this.cssWidth,
      viewportHeight: this.cssHeight,
      size: 20,
      allowPartial: true,
      maxIcons,
      obstacles,
    }
  }

  private projectHeatmap(): ScreenHeatmapPoint[] {
    if (this.heatmapPoints.length === 0) return []
    const viewport = this.viewport()
    const margin = this.heatmapOptions.radius + 8
    const points: ScreenHeatmapPoint[] = []
    for (const point of this.heatmapPoints) {
      const [x, y] = this.camera.project(
        [point.lon, point.lat] as const,
        viewport,
      )
      if (x < -margin || y < -margin
        || x > viewport.width + margin
        || y > viewport.height + margin) {
        continue
      }
      points.push({ x, y, weight: clampWeight(point.weight) })
    }
    return points
  }

  private projectSearchHighlights(): ProjectedSearchHighlight[] {
    if (this.searchHighlightPoints.length === 0) return []
    const viewport = this.viewport()
    return projectSearchHighlights(
      this.searchHighlightPoints,
      this.activeSearchHighlightId,
      (lon, lat) => this.camera.project([lon, lat], viewport),
      {
        width: viewport.width,
        height: viewport.height,
        margin: 20,
      },
    )
  }

  private projectGeoFills(): ScreenFillTriangle[] {
    if (this.geoFillGroups.size === 0) return []
    const viewport = this.viewport()
    const triangles: ScreenFillTriangle[] = []
    for (const layers of this.geoFillGroups.values()) {
      for (const layer of layers) {
        triangles.push(...buildScreenFillTriangles(
          layer.collection,
          (lon, lat) => this.camera.project([lon, lat], viewport),
          layer.colorFor,
          {
            width: viewport.width,
            height: viewport.height,
            margin: 32,
          },
        ))
      }
    }
    return triangles
  }

  private projectNetworkOverlay(): ScreenFillTriangle[] {
    if (this.networkEdgeGroups.size === 0
      && this.networkPointGroups.size === 0) return []
    const viewport = this.viewport()
    const edges = [...this.networkEdgeGroups.values()].flat()
    const points = [...this.networkPointGroups.values()].flat()
    return buildNetworkTriangles(
      edges,
      points,
      (lon, lat) => this.camera.project([lon, lat], viewport),
      {
        width: viewport.width,
        height: viewport.height,
        margin: 32,
      },
    )
  }

  private projectPointOverlays(): PointOverlayProjection[] {
    if (!this.pointProjectionDirty) return this.pointProjections
    const viewport = this.viewport()
    const zoom = this.camera.getView().zoom
    const projections: PointOverlayProjection[] = []
    for (const [group, features] of this.pointGroups) {
      const symbols = projectPointOverlay(
        features,
        (lon, lat) => this.camera.project([lon, lat], viewport),
        zoom,
        {
          width: viewport.width,
          height: viewport.height,
          margin: POINT_OVERLAY_MARGIN,
        },
        this.pointOptions.get(group),
      )
      if (symbols.length > 0) {
        projections.push({ group, features, symbols })
      }
    }
    this.pointProjections = projections
    this.pointProjectionDirty = false
    return projections
  }

  private projectAround(
    centerLon: number,
    centerLat: number,
    zoom: number,
    lon: number,
    lat: number,
  ): readonly [number, number] | null {
    const [centerX, centerY] = lonLatToWorld([centerLon, centerLat])
    const [worldX, worldY] = lonLatToWorld([lon, lat])
    const scale = WORLD_TILE_SIZE_PX * 2 ** zoom
    return [
      (worldX - centerX) * scale,
      (worldY - centerY) * scale,
    ]
  }

  private clusterLabels(): LabelBox[] {
    const projections = this.projectPointOverlays()
    const lineHeight = this.renderer.getLabelLineHeight()
    const labels: LabelBox[] = []
    for (const projection of projections) {
      for (const symbol of projection.symbols) {
        if (symbol.kind !== 'cluster') continue
        const text = String(symbol.count)
        const width = this.renderer.measureLabel(text)
        labels.push({
          id: `cluster-${projection.group}-${symbol.memberIndices[0]}`,
          text,
          x: symbol.x,
          y: symbol.y,
          priority: labels.length,
          left: symbol.x - width / 2,
          top: symbol.y - lineHeight / 2,
          width,
          height: lineHeight,
        })
      }
    }
    return labels
  }

  private layoutVisibleLabels(
    view: ViewState,
    obstacles: readonly LayoutRect[] = [],
    retained: readonly LabelBox[] = [],
  ): LabelBox[] {
    const inputs: LabelInput[] = []
    for (const row of this.drawnTiles) {
      const layers = this.layersByTile.get(row.key)
      if (!layers) continue
      const transform = this.transformFor(row.tile, view)
      const project = (point: readonly [number, number], extent: number) => {
        const scale = TILE_EXTENT / extent
        const x = point[0] * scale
        const y = point[1] * scale
        return {
          x: transform.a * x + transform.b * y + transform.c,
          y: transform.d * x + transform.e * y + transform.f,
        }
      }
      inputs.push(...collectLabelCandidates(
        layers,
        project,
        view.zoom,
      ).filter(label => this.ownsScreenPoint(row, transform, label))
        .map(label => ({ ...label, id: row.key + ':' + label.id })))
      inputs.push(...collectLineLabelCandidates(
        layers,
        project,
        view.zoom,
        { width: this.cssWidth, height: this.cssHeight },
      ).filter(label => this.ownsScreenPoint(row, transform, label))
        .map(label => ({ ...label, id: row.key + ':' + label.id })))
      if (inputs.length >= MAX_VISIBLE_LABEL_CANDIDATES) break
    }
    return layoutLabels(
      inputs,
      (text, scale) => this.renderer.measureLabel(text, scale),
      {
        viewportWidth: this.cssWidth,
        viewportHeight: this.cssHeight,
        lineHeight: this.renderer.getLabelLineHeight(),
        maxLabels: MAX_VISIBLE_LABELS,
        allowPartial: true,
        retained,
        obstacles,
      },
    )
  }

  private ownsScreenPoint(
    row: CoveredVectorTile, transform: ScreenTransform, point: { x: number, y: number },
  ): boolean {
    const local = invertTransform(transform, [point.x, point.y])
    return local !== null && this.tileOwnsPoint(row, local)
  }

  private tileOwnsPoint(row: CoveredVectorTile, [x, y]: readonly [number, number]): boolean {
    const count = 2 ** row.tile.z
    const worldX = (row.tile.x + x / TILE_EXTENT) / count
    const worldY = (row.tile.y + y / TILE_EXTENT) / count
    return row.coverage.some(rect => worldX >= rect.minX && worldX < rect.maxX
      && worldY >= rect.minY && worldY < rect.maxY)
  }

  private clipFor(transform: ScreenTransform, local: WorldRect): ScissorRect | null {
    const points = [
      [local.minX, local.minY],
      [local.maxX, local.minY],
      [local.minX, local.maxY],
      [local.maxX, local.maxY],
    ].map(([x, y]) => [
      transform.a * x + transform.b * y + transform.c,
      transform.d * x + transform.e * y + transform.f,
    ])
    const minX = Math.max(0, Math.floor(Math.min(...points.map((p) => p[0]))))
    const maxX = Math.min(
      this.cssWidth,
      Math.ceil(Math.max(...points.map((p) => p[0]))),
    )
    const minY = Math.max(0, Math.floor(Math.min(...points.map((p) => p[1]))))
    const maxY = Math.min(
      this.cssHeight,
      Math.ceil(Math.max(...points.map((p) => p[1]))),
    )
    if (maxX <= minX || maxY <= minY) return null
    return {
      x: Math.floor(minX * this.pixelRatio),
      y: Math.floor((this.cssHeight - maxY) * this.pixelRatio),
      width: Math.max(1, Math.ceil((maxX - minX) * this.pixelRatio)),
      height: Math.max(1, Math.ceil((maxY - minY) * this.pixelRatio)),
    }
  }

  private trimCache(): void {
    while (this.layersByTile.size > this.maxCachedTiles) {
      const oldest = this.layersByTile.keys().next().value
      if (oldest === undefined) return
      this.layersByTile.delete(oldest)
    }
  }

  private reportError(key: string, error: unknown): void {
    if (this.failedTiles.has(key)) return
    this.failedTiles.add(key)
    const normalized = error instanceof Error
      ? error
      : new Error(String(error))
    this.onError?.(normalized)
    this.reportStatus()
  }

  private coverageState(): VectorMapStatus['coverage'] {
    if (this.overlay) return 'overlay'
    if (this.catalogState !== 'ready') return this.catalogState
    return this.plannedTiles.length ? 'covered' : 'none'
  }

  private drawNoData(view: ViewState, viewport: Viewport): void {
    if (this.catalogState !== 'ready' || this.overlay || this.coverageMask === null) return
    const transform = this.transformFor({ z: 0, x: 0, y: 0 }, view)
    const project = (x: number, y: number): [number, number] => [
      (transform.a * x + transform.b * y) * TILE_EXTENT + transform.c,
      (transform.d * x + transform.e * y) * TILE_EXTENT + transform.f,
    ]
    const labels = noDataLabels(viewport, project(0, 0), this.renderer.measureLabel(NO_DATA_TEXT),
      this.renderer.getLabelLineHeight())
    const shade = this.theme === 'dark' ? 0.72 : 0.43
    this.renderer.renderOverlayLabels(labels, [shade, shade, shade, 1], viewport)
    if (this.coverageMask.length) {
      const color = styleClearColor(this.styleProfile, this.theme)
      this.renderer.renderGeoFills(coverageTriangles(this.coverageMask, project, color), viewport)
    }
  }

  private reportStatus(): void {
    this.onStatus?.({
      coverage: this.coverageState(),
      loadedTiles: this.layersByTile.size,
      plannedTiles: this.plannedTiles.length,
      visibleTiles: this.plannedTiles.filter(row => this.layersByTile.has(row.key)).length,
      errors: this.failedTiles.size,
    })
  }

  private viewport(): Viewport {
    return { width: this.cssWidth, height: this.cssHeight }
  }

  private installInput(): void {
    this.canvas.addEventListener('pointerdown', this.onPointerDown)
    this.canvas.addEventListener('pointermove', this.onPointerMove)
    this.canvas.addEventListener('pointerup', this.onPointerUp)
    this.canvas.addEventListener('pointercancel', this.onPointerUp)
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false })
    this.canvas.addEventListener('dblclick', this.onDoubleClick)
    this.canvas.addEventListener('click', this.onCanvasClick)
  }

  private uninstallInput(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown)
    this.canvas.removeEventListener('pointermove', this.onPointerMove)
    this.canvas.removeEventListener('pointerup', this.onPointerUp)
    this.canvas.removeEventListener('pointercancel', this.onPointerUp)
    this.canvas.removeEventListener('wheel', this.onWheel)
    this.canvas.removeEventListener('dblclick', this.onDoubleClick)
    this.canvas.removeEventListener('click', this.onCanvasClick)
  }

  private releasePointerCapture(): void {
    const pointer = this.pointer
    this.pointer = null
    if (!pointer) return
    try {
      if (this.canvas.hasPointerCapture(pointer.id)) {
        this.canvas.releasePointerCapture(pointer.id)
      }
    } catch {
      // 画布可能已从 DOM 移除；浏览器会自动释放捕获。
    }
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY }
    this.canvas.setPointerCapture(event.pointerId)
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.pointer || this.pointer.id !== event.pointerId) return
    this.panByPixels(
      event.clientX - this.pointer.x,
      event.clientY - this.pointer.y,
    )
    this.pointer.x = event.clientX
    this.pointer.y = event.clientY
  }

  private onPointerUp = (event: PointerEvent): void => {
    if (!this.pointer || this.pointer.id !== event.pointerId) return
    this.releasePointerCapture()
  }

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault()
    this.zoomBy(-event.deltaY * 0.002)
  }

  private onDoubleClick = (event: MouseEvent): void => {
    event.preventDefault()
    this.zoomBy(1)
  }

  private onCanvasClick = (event: MouseEvent): void => {
    const rect = this.canvas.getBoundingClientRect()
    const screen: [number, number] = [
      event.clientX - rect.left,
      event.clientY - rect.top,
    ]
    const lonLat = this.camera.unproject(screen, this.viewport())
    this.onFeatureClick?.(this.pick(lonLat))
  }
}

function normalizePointFeatures(
  features: readonly PointOverlayFeature[],
): PointOverlayFeature[] {
  const normalized: PointOverlayFeature[] = []
  for (const feature of features.slice(0, MAX_POINT_OVERLAY_POINTS)) {
    if (!isFiniteCoordinate(feature.lon, feature.lat)) continue
    const color = normalizeColor(feature.color)
    if (!color) continue
    normalized.push({
      ...feature,
      lon: feature.lon,
      lat: feature.lat,
      radius: Number.isFinite(feature.radius)
        ? Math.max(0.5, Math.min(32, feature.radius))
        : 6,
      color,
      properties: feature.properties
        ? { ...feature.properties }
        : undefined,
    })
  }
  return normalized
}

function isFiniteCoordinate(lon: number, lat: number): boolean {
  return Number.isFinite(lon)
    && Number.isFinite(lat)
    && lon >= -180
    && lon <= 180
    && lat >= -85.0511287798066
    && lat <= 85.0511287798066
}

function normalizeColor(
  color: PointOverlayFeature['color'],
): PointOverlayFeature['color'] | null {
  if (!Array.isArray(color) || color.length !== 4) return null
  if (color.some((value) => !Number.isFinite(value))) return null
  return [
    clampColor(color[0]),
    clampColor(color[1]),
    clampColor(color[2]),
    clampColor(color[3]),
  ]
}

function clampColor(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function iconRect(icon: IconBox): LayoutRect {
  return {
    left: icon.left,
    top: icon.top,
    width: icon.size,
    height: icon.size,
  }
}

function labelRect(label: LabelBox): LayoutRect {
  return labelScreenBounds(label)
}

/** 计算某张瓦片从 4096 局部坐标到 CSS 屏幕坐标的仿射变换。 */
export function tileScreenTransform(
  tile: TileId,
  view: ViewState,
  viewport: Viewport,
): ScreenTransform {
  const [centerX, centerY] = lonLatToWorld(view.center)
  const count = 2 ** tile.z
  const scale = 256 * 2 ** view.zoom
  const radians = view.bearing * Math.PI / 180
  const cosine = Math.cos(radians)
  const sine = Math.sin(radians)
  const baseX = (tile.x / count - centerX) * scale
  const baseY = (tile.y / count - centerY) * scale
  return {
    a: scale * cosine / (TILE_EXTENT * count),
    b: -scale * sine / (TILE_EXTENT * count),
    c: viewport.width / 2 + baseX * cosine - baseY * sine,
    d: scale * sine / (TILE_EXTENT * count),
    e: scale * cosine / (TILE_EXTENT * count),
    f: viewport.height / 2 + baseX * sine + baseY * cosine,
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function invertTransform(
  transform: ScreenTransform,
  screen: readonly [number, number],
): [number, number] | null {
  const determinant = transform.a * transform.e - transform.b * transform.d
  if (Math.abs(determinant) < 1e-12) return null
  const x = screen[0] - transform.c
  const y = screen[1] - transform.f
  return [
    (transform.e * x - transform.b * y) / determinant,
    (-transform.d * x + transform.a * y) / determinant,
  ]
}
