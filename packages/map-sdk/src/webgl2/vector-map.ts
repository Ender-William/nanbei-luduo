/** 浏览器地图运行时。统一相机、资源加载、GPU 绘制和宿主覆盖层的生命周期。 */

import { IdleWaiters, type IdleOptions } from '../core/idle.ts'
export type { IdleOptions } from '../core/idle.ts'
import { CanvasLayout } from './canvas-layout.ts'
import { MapInput } from './map-input.ts'
import { Camera, pitchScale, type FitBoundsOptions, type MapBounds, type ViewState, type Viewport } from '../core/camera.ts'
import { MapDataClient, type RegionManifest } from '../service/client.ts'
import { lonLatToWorld, type LonLat, type WorldRect } from '../core/mercator.ts'
import {
  planVectorTileCoverage,
  noDataMask,
  resolveVectorTileCoverage,
  tileLocalCoverage,
  tileSource,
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
import { planTileResources, resourceUrl, type TileResource } from '../core/tile-resources.ts'
import { tileKey, type TileId } from '../core/tile.ts'
import {
  decodeDemRgbTerrain,
  decodeFloat32Terrain,
  terrainTileUrl,
} from '../core/terrain.ts'
import { ElevationField, elevationGrid, MAX_GRID_SIDE, planTerrainTiles } from '../core/terrain-field.ts'
import { buildTerrainSurface, flatY, surfaceY, type TerrainSurface } from '../core/terrain-surface.ts'
import { drapeSymbols, flattenSymbols, iconRect } from '../text/drape-symbols.ts'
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
  filterVectorTileLayers,
  normalizeMapLayerVisibility,
  type MapLayerId,
  type MapLayerVisibility,
} from '../style/layer-mode.ts'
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
  /** 传给目录、瓦片、字体和图标请求的默认请求头。 */
  headers?: HeadersInit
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
  layers?: Partial<MapLayerVisibility>
  /** 服务端 SVG sprite；加载失败时保留内置图标。 */
  spriteUrl?: string
  /** 服务端 WOFF2 字体清单与资源基址；失败时保留系统字体。 */
  fontManifestUrl?: string
  fontBaseUrl?: string
  onFeatureClick?: (hit: VectorFeatureHit | null) => void
  onViewChange?: (view: ViewState) => void
  /** Read-only metadata for attribution and host overlays after catalog discovery. */
  onCatalogChange?: (packages: readonly RegionManifest[]) => void
  /** 实际参与视口绘制的地图包变化，用于动态展示署名和图层能力。 */
  onCoverageChange?: (packages: readonly RegionManifest[]) => void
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

/** 可跨框架订阅的地图运行时事件。监听器同步执行，返回值用于取消订阅。 */
export interface VectorMapEventMap {
  viewchange: ViewState
  catalogchange: readonly RegionManifest[]
  coveragechange: readonly RegionManifest[]
  featureclick: VectorFeatureHit | null
  contextlost: undefined
  contextrestored: undefined
  status: VectorMapStatus
  error: Error
  destroy: undefined
}

export type VectorMapEventListener<K extends keyof VectorMapEventMap> =
  (payload: VectorMapEventMap[K]) => void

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
  private renderer: WebGL2Renderer
  private readonly renderingOptions: Pick<VectorMapOptions,
    'maxPreparedTiles' | 'antialias' | 'spriteUrl' | 'fontManifestUrl' | 'fontBaseUrl'>
  private readonly waiters = new IdleWaiters<VectorMapStatus>()
  private assetRequest?: AbortController
  private contextLost = false
  private drawing = false
  private packages: RegionManifest[] = []
  private visiblePackages: RegionManifest[] = []
  private coverageKey = '[]'
  private readonly camera: Camera
  private readonly scheduler: TileScheduler
  private readonly decoder = new TileDecoder()
  private readonly baseUrl: string
  private readonly client: MapDataClient
  private catalogRequest?: AbortController
  private catalogState: 'loading' | 'ready' | 'error' = 'loading'
  private tileSources: readonly VectorTileSource[] = []
  private readonly token?: string | null
  private readonly headers: Headers
  private readonly fetchImpl: typeof fetch
  private readonly maxTiles: number
  private readonly maxCachedTiles: number
  private readonly input?: MapInput
  private readonly overlay: boolean
  private readonly layout: CanvasLayout
  private theme: MapTheme
  private styleProfile: MapStyleProfile
  private layerVisibility: MapLayerVisibility
  private readonly visibleLayersByTile = new Map<string, VectorTileLayer[]>()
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
  private versionConflictNotified = false
  private reportedStatusKey: string | null = null
  private readonly listeners = new Map<
    keyof VectorMapEventMap,
    Set<(payload: unknown) => void>
  >()
  private readonly layersByTile = new Map<string, VectorTileLayer[]>()
  private readonly thematicByTile = new Map<string, Map<string, VectorTileLayer[]>>()
  private activeResources = new Set<string>()
  private readonly pendingTiles = new Set<string>()
  private readonly failedTiles = new Set<string>()
  private readonly grids = new Map<string, Float32Array>()
  private terrainPlan: CoveredVectorTile[] = []
  private field?: ElevationField
  private surface: TerrainSurface | null = null
  private surfaceDirty = true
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

  constructor(options: VectorMapOptions) {
    this.canvas = options.canvas
    this.layout = new CanvasLayout(this.canvas)
    this.client = new MapDataClient(options.baseUrl, {
      fetchImpl: options.fetchImpl,
      token: options.token,
      headers: options.headers,
    })
    this.baseUrl = this.client.baseUrl
    this.token = options.token
    this.fetchImpl = this.client.fetchImpl
    this.headers = this.client.headers
    this.maxTiles = checkedBudget(options.maxTiles, 128)
    this.maxCachedTiles = Math.max(this.maxTiles, checkedBudget(options.maxCachedTiles, 256))
    this.renderingOptions = {
      maxPreparedTiles: Math.max(this.maxTiles, checkedBudget(options.maxPreparedTiles, 256)),
      antialias: options.antialias, spriteUrl: options.spriteUrl,
      fontManifestUrl: options.fontManifestUrl, fontBaseUrl: options.fontBaseUrl,
    }
    this.overlay = options.overlay ?? false
    this.theme = options.theme ?? 'light'
    this.styleProfile = normalizeStyleProfile(options.styleProfile)
    this.layerVisibility = normalizeMapLayerVisibility(options.layers)
    this.bindOptions(options)
    this.camera = new Camera({
      ...DEFAULT_VIEW,
      ...options.initialView,
    })
    this.scheduler = new TileScheduler({
      baseUrl: this.baseUrl,
      style: 'default-light',
      maxConcurrent: options.maxConcurrent ?? 4,
    })
    this.renderer = this.createRenderer()
    this.canvas.addEventListener('webglcontextlost', this.onContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored)
    if (options.interactive !== false) {
      this.input = new MapInput(this.canvas, {
        pan: (dx, dy) => this.panByPixels(dx, dy),
        zoom: (delta, from, to) => from ? this.zoomAt(delta, from, to) : this.zoomBy(delta),
        click: at => this.emit('featureclick', this.pick(this.unproject(at))),
      })
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize())
      this.resizeObserver.observe(this.canvas)
    }
    this.resize()
    this.loadAssets()
    if (!this.overlay) this.discoverCatalog()
  }

  private bindOptions(options: VectorMapOptions): void {
    if (options.onError) this.on('error', options.onError)
    if (options.onFeatureClick) this.on('featureclick', options.onFeatureClick)
    if (options.onViewChange) this.on('viewchange', options.onViewChange)
    if (options.onCatalogChange) this.on('catalogchange', options.onCatalogChange)
    if (options.onCoverageChange) this.on('coveragechange', options.onCoverageChange)
    if (options.onStatus) this.on('status', options.onStatus)
  }

  private createRenderer(): WebGL2Renderer {
    const rect = this.canvas.getBoundingClientRect()
    const device = Math.min(MAX_DEVICE_PIXEL_RATIO, Math.max(1, globalThis.devicePixelRatio || 1))
    const renderer = new WebGL2Renderer(this.canvas, {
      styleProfile: this.styleProfile,
      maxPreparedTiles: this.renderingOptions.maxPreparedTiles,
      overlay: this.overlay,
      antialias: this.renderingOptions.antialias ?? shouldEnableAntialias(rect.width, rect.height, device),
      pixelRatio: device,
    })
    renderer.setTheme(this.theme)
    return renderer
  }

  private loadAssets(): void {
    if (this.destroyed || this.contextLost) return
    const options = this.renderingOptions
    this.assetRequest?.abort()
    const request = new AbortController()
    const args = [this.token ?? null, this.fetchImpl, this.headers, request.signal] as const
    const pending: Promise<void>[] = []
    if (!this.overlay || options.spriteUrl) {
      pending.push(this.renderer.loadIconSprite(options.spriteUrl ?? this.baseUrl + '/sprite/default-light.svg', ...args))
    }
    if (!this.overlay || options.fontManifestUrl) {
      pending.push(this.renderer.loadGlyphFonts(options.fontManifestUrl ?? this.baseUrl + '/fonts/manifest.json',
        options.fontBaseUrl ?? this.baseUrl + '/fonts', ...args))
    }
    if (pending.length === 0) return
    this.assetRequest = request
    void Promise.allSettled(pending).then(results => {
      if (this.assetRequest !== request || request.signal.aborted) return
      this.assetRequest = undefined
      for (const result of results) {
        if (result.status === 'rejected') this.notifyError(result.reason)
      }
      this.symbolFrame = undefined
      this.schedule()
    })
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }

  /** 订阅运行时事件；返回的函数可以安全地重复调用。 */
  on<K extends keyof VectorMapEventMap>(
    event: K,
    listener: VectorMapEventListener<K>,
  ): () => void {
    if (this.destroyed) return () => {}
    const bucket = this.listeners.get(event) ?? new Set<(payload: unknown) => void>()
    bucket.add(listener as (payload: unknown) => void)
    this.listeners.set(event, bucket)
    return () => this.off(event, listener)
  }

  /** 移除一个运行时事件监听器。 */
  off<K extends keyof VectorMapEventMap>(
    event: K,
    listener: VectorMapEventListener<K>,
  ): void {
    const bucket = this.listeners.get(event)
    if (!bucket) return
    bucket.delete(listener as (payload: unknown) => void)
    if (bucket.size === 0) this.listeners.delete(event)
  }

  getView(): ViewState {
    return this.camera.getView()
  }

  /** 经纬度到画布 CSS 像素。包含当前画面使用的倾角与高程。 */
  project(point: LonLat): [number, number] {
    const [x, y] = this.camera.project(point, this.viewport())
    return [x, surfaceY(this.surface, x, y)]
  }

  unproject([x, y]: readonly [number, number]): LonLat {
    return this.camera.unproject([x, flatY(this.surface, x, y)], this.viewport())
  }

  /** 当前可见 DEM 的插值海拔（米）。未请求、无覆盖或还在加载时返回 null。 */
  getElevation(point: LonLat): number | null {
    if (!this.field || !this.getView().pitch) return null
    return this.field.sample(...lonLatToWorld(point))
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

  getLayerVisibility(): Readonly<MapLayerVisibility> {
    return { ...this.layerVisibility }
  }

  setLayerEnabled(layer: MapLayerId, enabled: boolean): void {
    if (this.layerVisibility[layer] === enabled) return
    this.layerVisibility = { ...this.layerVisibility, [layer]: enabled }
    this.visibleLayersByTile.clear()
    this.symbolFrame = undefined
    this.requestRender()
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
    const edges = this.networkEdgeGroups.delete(group)
    const points = this.networkPointGroups.delete(group)
    if (!edges && !points) return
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
    if (normalized.length === 0) return this.clearPointOverlayGroup(group)
    this.pointGroups.set(group, normalized)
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

  /** 更新目录及显示资源，保留相机和用户的主题偏好。 */
  async refreshCatalog(): Promise<void> {
    if (this.destroyed) return
    this.loadAssets()
    if (!this.overlay) await this.loadCatalog(true)
  }

  getVisiblePackages(): readonly RegionManifest[] {
    return structuredClone(this.visiblePackages)
  }

  private async loadCatalog(manual: boolean): Promise<void> {
    this.catalogRequest?.abort()
    const request = new AbortController()
    this.catalogRequest = request
    try {
      const packages = await this.client.catalog({ signal: request.signal })
      if (request.signal.aborted || this.destroyed) return
      const sources = packages.map(tileSource)
      const changed = JSON.stringify(sources) !== JSON.stringify(this.tileSources)
      if (changed) this.symbolFrame = undefined
      this.packages = structuredClone(packages)
      this.tileSources = sources
      this.catalogState = 'ready'
      const versions = new Map(packages.map(p => [p.region_code, p.package_version]))
      this.drawnTiles = this.drawnTiles.filter(row =>
        row.source.region && versions.get(row.source.region) === row.source.version)
      if (manual || changed) this.failedTiles.clear()
      if (manual) this.versionConflictNotified = false
      this.requestRender()
      this.emit('catalogchange', packages)
    } catch (error) {
      if (request.signal.aborted) return
      if (this.catalogState !== 'ready') this.catalogState = 'error'
      this.schedule()
      throw error
    } finally {
      if (this.catalogRequest === request) this.catalogRequest = undefined
    }
  }

  private discoverCatalog(): void {
    void this.loadCatalog(false).catch(error => this.notifyError(error))
  }

  private updateCoverage(): void {
    const regions = new Set(this.plannedTiles.map(row => row.source.region))
    const packages = this.packages.filter(p => regions.has(p.region_code))
    const key = JSON.stringify(packages)
    if (key === this.coverageKey) return
    this.coverageKey = key
    this.visiblePackages = packages
    this.emit('coveragechange', this.getVisiblePackages())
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

  /** 以画布内的 CSS 像素为缩放锚点。可再指定手势结束时的像素位置。 */
  zoomAt(delta: number, from: readonly [number, number], to = from): void {
    const before = this.camera.getView()
    const plane = ([x, y]: readonly [number, number]) => [x, flatY(this.surface, x, y)] as const
    this.camera.zoomAt(delta, plane(from), this.viewport(), plane(to))
    this.markViewChanged(before)
  }

  fitBounds(bounds: MapBounds, options: FitBoundsOptions = {}): void {
    const before = this.camera.getView()
    this.camera.fitBounds(bounds, this.viewport(), options)
    this.markViewChanged(before)
  }

  private markViewChanged(before: ViewState): void {
    this.lastInteractionAt = performance.now()
    this.pointProjectionDirty = true
    const after = this.camera.getView()
    this.surface = null
    this.surfaceDirty = true
    if (before.zoom !== after.zoom || before.bearing !== after.bearing
      || before.pitch !== after.pitch
      || before.center[0] !== after.center[0] || before.center[1] !== after.center[1]) {
      this.needsLoad = true
      this.emit('viewchange', after)
    }
    this.schedule()
  }

  getStats(): RenderStats {
    return { ...this.stats }
  }

  /** 等待 GPU 完成当前帧，仅用于性能基准与故障诊断。 */
  waitForGpu(): void {
    if (!this.destroyed && !this.contextLost) this.renderer.waitForGpu()
  }

  /** 立即同步渲染一帧，仅供性能基准与故障诊断。 */
  renderNow(): void {
    if (!this.destroyed && !this.contextLost && !this.drawing) this.renderFrame()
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
      const layers = this.visibleLayersFor(row.key)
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
    this.waiters.destroy()
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    this.assetRequest?.abort()
    this.assetRequest = undefined
    this.catalogRequest?.abort()
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.resizeObserver?.disconnect()
    this.input?.destroy()
    this.scheduler.clear()
    this.decoder.destroy()
    this.layersByTile.clear()
    this.thematicByTile.clear()
    this.activeResources.clear()
    this.failedTiles.clear()
    this.pendingTiles.clear()
    this.visibleLayersByTile.clear()
    this.grids.clear()
    this.field = undefined
    this.surface = null
    this.terrainPlan = []
    this.drawnTiles = []
    this.plannedTiles = []
    this.tileSources = []
    this.visiblePackages = []
    this.packages = []
    this.heatmapPoints = []
    this.searchHighlightPoints = []
    this.geoFillGroups.clear()
    this.networkEdgeGroups.clear()
    this.networkPointGroups.clear()
    this.pointGroups.clear()
    this.pointOptions.clear()
    this.pointProjections = []
    if (!this.contextLost) this.renderer.destroy()
    this.layout.restore()
    this.emit('destroy', undefined)
    this.listeners.clear()
  }

  private onContextLost = (event: Event): void => {
    event.preventDefault()
    if (this.destroyed || this.contextLost) return
    this.contextLost = true
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.assetRequest?.abort()
    this.assetRequest = undefined
    this.activeResources.clear()
    this.scheduler.cancelOutside(this.activeResources)
    this.renderer.destroy()
    this.emit('contextlost', undefined)
  }

  private onContextRestored = (): void => {
    if (this.destroyed || !this.contextLost) return
    try {
      this.renderer = this.createRenderer()
      this.contextLost = false
      this.symbolFrame = undefined
      this.resize()
      this.loadAssets()
      this.emit('contextrestored', undefined)
    } catch (error) {
      this.notifyError(error)
    }
  }

  private schedule(): void {
    if (this.destroyed || this.contextLost || this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      if (this.destroyed || this.contextLost) return
      if (!this.renderer.tryAcquireFrame()) return this.schedule()
      this.renderFrame()
    })
  }

  private renderFrame(): void {
    this.drawing = true
    try {
      if (this.needsLoad) {
        this.needsLoad = false
        this.loadVisibleTiles()
      }
      if (!this.destroyed && !this.contextLost) this.draw()
    } finally {
      this.drawing = false
      this.checkIdle()
    }
  }

  /** 重新测量画布并按设备像素比调整渲染缓冲。 */
  resize(): void {
    if (this.destroyed || this.contextLost) return
    const rect = this.canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    this.cssWidth = Math.max(1, Math.round(rect.width))
    this.cssHeight = Math.max(1, Math.round(rect.height))
    this.pixelRatio = computePixelRatio(
      this.cssWidth,
      this.cssHeight,
      Math.min(
        MAX_DEVICE_PIXEL_RATIO,
        Math.max(1, globalThis.devicePixelRatio || 1),
      ),
    )
    this.layout.resize(rect, () => this.renderer.resize(this.cssWidth, this.cssHeight, this.pixelRatio, false))
    this.pointProjectionDirty = true
    this.requestRender()
  }

  private loadVisibleTiles(): void {
    if (this.overlay) return
    this.coverageMask = noDataMask(this.camera.getView(), this.viewport(), this.tileSources)
    this.plannedTiles = planVectorTileCoverage(
      this.camera.getView(), this.viewport(), this.tileSources, this.maxTiles,
    )
    const resources = planTileResources(this.plannedTiles, this.layerVisibility)
    this.terrainPlan = planTerrainTiles(this.getView(), this.viewport(), this.tileSources, this.maxTiles)
    this.surfaceDirty = true
    this.activeResources = new Set([...resources, ...this.terrainPlan].map(resource => resource.key))
    this.scheduler.cancelOutside(this.activeResources)
    for (const key of this.failedTiles) {
      if (!this.activeResources.has(key)) this.failedTiles.delete(key)
    }
    for (const resource of resources) this.queueCoveredTile(resource)
    for (const row of this.terrainPlan) this.queueTerrainTile(row)
    this.trimCache()
    this.updateCoverage()
    this.reportStatus()
  }

  private cacheResource(resource: TileResource, layers: VectorTileLayer[]): void {
    const owner = resource.owner.key
    if (resource.layer && resource.layer !== 'base') {
      const selected = this.thematicByTile.get(owner) ?? new Map<string, VectorTileLayer[]>()
      selected.set(resource.layer, layers)
      this.thematicByTile.set(owner, selected)
      if (!layers.length) return
    } else {
      this.layersByTile.set(owner, layers)
    }
    this.visibleLayersByTile.delete(owner)
    this.trimCache()
    this.schedule()
  }

  private queueCoveredTile(resource: TileResource): void {
    const { owner, key, layer } = resource
    const cached = layer && layer !== 'base'
      ? this.thematicByTile.get(owner.key)?.has(layer) : this.layersByTile.has(key)
    if (cached || this.failedTiles.has(key) || this.pendingTiles.has(key)) return
    this.pendingTiles.add(key)
    this.scheduler.request(owner.tile, (_, signal) => this.fetchTile(resource, signal), key)
      .then(data => data.byteLength === 0 ? [] : this.decoder.decode(data))
      .then(layers => {
        if (!this.destroyed && this.activeResources.has(key)) this.cacheResource(resource, layers)
      }).catch(error => this.resourceError(key, error)).finally(() => this.finishResource(key))
  }

  private resourceError(key: string, error: unknown): void {
    if (this.destroyed || !this.activeResources.has(key)) return
    if (isAbort(error)) return this.requestRender()
    if (error instanceof TileVersionConflictError && !this.versionConflictNotified) {
      this.versionConflictNotified = true
      this.discoverCatalog()
    }
    this.reportError(key, error)
  }

  private finishResource(key: string): void {
    this.pendingTiles.delete(key)
    if (!this.destroyed && this.activeResources.has(key)) this.reportStatus()
    this.checkIdle()
  }

  private queueTerrainTile({ key, tile, source }: CoveredVectorTile): void {
    const terrain = source.terrain
    if (!terrain || this.grids.has(key) || this.failedTiles.has(key) || this.pendingTiles.has(key)) return
    this.pendingTiles.add(key)
    this.scheduler.request(tile, (_, signal) => this.fetchTerrainTile(tile, source, signal), key)
      .then(async data => {
        if (this.destroyed || !data.byteLength || !this.activeResources.has(key)) return
        const grid = elevationGrid(await decodeTerrainPayload(data, terrain.format))
        if (this.destroyed || !this.activeResources.has(key)) return
        this.grids.set(key, grid)
        this.surfaceDirty = true
        this.trimCache()
        this.schedule()
      }).catch(error => this.resourceError(key, error)).finally(() => this.finishResource(key))
  }

  private async fetchTerrainTile(
    tile: TileId,
    source: VectorTileSource,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    if (!source.region || !source.terrain) return new ArrayBuffer(0)
    const url = terrainTileUrl(
      this.baseUrl,
      source.region,
      tile,
      source.terrain.format,
      source.version,
      source.terrain.tilePath,
    )
    const headers = this.requestHeaders({
      Accept: source.terrain.format === 'float32'
        ? 'application/octet-stream'
        : 'image/png',
    })
    const response = await this.fetchImpl(url, { signal, headers })
    if (response.status === 404) return new ArrayBuffer(0)
    if (response.status === 409) {
      throw new TileVersionConflictError(
        '地形瓦片地图包版本已更新，请刷新目录',
      )
    }
    if (!response.ok) {
      throw new TileRequestError(
        '地形瓦片请求失败：' + response.status,
        isRetryableTileStatus(response.status),
      )
    }
    return response.arrayBuffer()
  }

  private async fetchTile(resource: TileResource, signal: AbortSignal): Promise<ArrayBuffer> {
    const url = resourceUrl(this.baseUrl, resource)
    const headers = this.requestHeaders({
      Accept: 'application/vnd.mapbox-vector-tile',
    })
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

  private requestHeaders(extra: Record<string, string>): Headers {
    const headers = new Headers(this.headers)
    for (const [name, value] of Object.entries(extra)) headers.set(name, value)
    if (this.token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.token}`)
    }
    return headers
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
    this.updateSurface(view, viewport)
    this.renderer.renderTerrain(this.surface)
    if (this.surface) total.drawCalls++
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
    const { labels, icons } = this.overlay
      ? { labels: [], icons: [] }
      : this.layoutVisibleSymbols(view)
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
      const layers = this.visibleLayersFor(row.key)
      if (layers && !this.renderer.prepareTile(row.key, layers, row.tile.z)) this.schedule()
    }
    this.drawnTiles = resolveVectorTileCoverage(this.plannedTiles, this.drawnTiles,
      row => this.layersByTile.has(row.key) && this.renderer.hasPrepared(row.key))
    for (const row of this.drawnTiles) {
      const layers = this.visibleLayersFor(row.key)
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

  private updateSurface(view: ViewState, viewport: Viewport): void {
    if (!this.surfaceDirty) return
    this.surfaceDirty = false
    this.pointProjectionDirty = true
    this.field = new ElevationField(this.terrainPlan, this.grids)
    const field = this.field
    this.surface = field.empty ? null : buildTerrainSurface(view, viewport, (x, y) => field.sample(x, y))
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
    const previous = panSymbols(this.symbolFrame, this.camera, viewport)
    const retained = previous && drapeSymbols(previous, this.surface)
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
    const visible = { labels, icons }
    if (advanceSymbolOpacity(visible, performance.now(), retained !== null)) this.schedule()
    this.symbolFrame = { ...flattenSymbols(visible, this.surface), view, viewport }
    return visible
  }

  private symbolProjection(transform: ScreenTransform) {
    return (point: readonly [number, number], extent: number) => {
      const scale = TILE_EXTENT / extent
      const x = point[0] * scale, y = point[1] * scale
      const u = transform.a * x + transform.b * y + transform.c
      const v = transform.d * x + transform.e * y + transform.f
      return { x: u, y: surfaceY(this.surface, u, v) }
    }
  }

  private collectVisibleIconCandidates(view: ViewState): IconCandidate[] {
    const inputs: IconCandidate[] = []
    for (const row of this.drawnTiles) {
      const layers = this.visibleLayersFor(row.key)
      if (!layers) continue
      const transform = this.transformFor(row.tile, view)
      inputs.push(...collectIconCandidates(
        layers,
        this.symbolProjection(transform),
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
      const [x, y] = this.project([point.lon, point.lat])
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
      (lon, lat) => this.project([lon, lat]),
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
          (lon, lat) => this.project([lon, lat]),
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
      (lon, lat) => this.project([lon, lat]),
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
        (lon, lat) => this.project([lon, lat]),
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
    const camera = new Camera({ ...this.getView(), center: [centerLon, centerLat], zoom })
    return camera.project([lon, lat], { width: 0, height: 0 })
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
      const layers = this.visibleLayersFor(row.key)
      if (!layers) continue
      const transform = this.transformFor(row.tile, view)
      const project = this.symbolProjection(transform)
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
    const local = invertTransform(transform, [point.x, flatY(this.surface, point.x, point.y)])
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

  private visibleLayersFor(key: string): VectorTileLayer[] | undefined {
    const raw = this.layersByTile.get(key)
    if (!raw) return undefined
    const cached = this.visibleLayersByTile.get(key)
    if (cached) return cached
    const overlays = this.thematicByTile.get(key)
    const layers = overlays ? [...raw, ...Array.from(overlays.values()).flat()] : raw
    const visible = filterVectorTileLayers(layers, this.layerVisibility)
    this.visibleLayersByTile.set(key, visible)
    return visible
  }

  private trimCache(): void {
    for (const key of this.layersByTile.keys()) {
      if (this.layersByTile.size <= this.maxCachedTiles) break
      if (this.activeResources.has(key)) continue
      this.layersByTile.delete(key)
      this.thematicByTile.delete(key)
      this.visibleLayersByTile.delete(key)
    }
    for (const key of this.grids.keys()) {
      if (this.grids.size <= this.maxCachedTiles) break
      if (!this.activeResources.has(key)) this.grids.delete(key)
    }
    for (const key of this.thematicByTile.keys()) {
      if (!this.activeResources.has(key) && !this.layersByTile.has(key)) this.thematicByTile.delete(key)
    }
  }

  private reportError(key: string, error: unknown): void {
    if (this.failedTiles.has(key)) return
    this.failedTiles.add(key)
    const normalized = error instanceof Error
      ? error
      : new Error(String(error))
    this.notifyError(normalized)
    this.reportStatus()
  }

  private notifyError(error: unknown): void {
    if (this.destroyed) return
    const normalized = error instanceof Error
      ? error
      : new Error(String(error))
    this.emit('error', normalized)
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

  /** 等待目录、字体、图标、可见瓦片和帧队列完成。错误数在状态中返回。 */
  whenIdle(options: IdleOptions = {}): Promise<VectorMapStatus> {
    const promise = this.waiters.wait(options)
    this.checkIdle()
    return promise
  }

  private checkIdle(): void {
    if (this.destroyed || this.contextLost || this.drawing || this.raf || this.needsLoad
      || this.assetRequest || this.catalogRequest || this.pendingTiles.size) return
    if (!this.failedTiles.size) this.versionConflictNotified = false
    this.waiters.resolve(this.getStatus())
  }

  getStatus(): VectorMapStatus {
    return {
      coverage: this.coverageState(),
      loadedTiles: this.layersByTile.size,
      plannedTiles: this.plannedTiles.length,
      visibleTiles: this.plannedTiles.filter(row => this.layersByTile.has(row.key)).length,
      errors: this.failedTiles.size,
    }
  }

  private reportStatus(): void {
    if (this.destroyed) return
    const status = this.getStatus()
    const key = [status.coverage, status.loadedTiles, status.plannedTiles,
      status.visibleTiles, status.errors].join('|')
    if (key === this.reportedStatusKey) return
    this.reportedStatusKey = key
    this.emit('status', status)
  }

  private emit<K extends keyof VectorMapEventMap>(
    event: K,
    payload: VectorMapEventMap[K],
  ): void {
    const bucket = this.listeners.get(event)
    if (!bucket) return
    for (const listener of [...bucket]) {
      try {
        listener(payload)
      } catch (error) {
        if (event !== 'error') {
          this.emit('error', error instanceof Error ? error : new Error(String(error)))
        }
      }
    }
  }

  private viewport(): Viewport {
    return { width: this.cssWidth, height: this.cssHeight }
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

async function decodeTerrainPayload(
  data: ArrayBuffer,
  format: 'float32' | 'dem-rgb',
): Promise<Float32Array> {
  if (data.byteLength > MAX_GRID_SIDE ** 2 * 5) throw new Error('地形网格过大')
  if (format === 'float32') return decodeFloat32Terrain(data)
  if (typeof createImageBitmap !== 'function') {
    throw new Error('当前浏览器不支持 DEM RGB 解码')
  }
  const bitmap = await createImageBitmap(
    new Blob([new Uint8Array(data)], { type: 'image/png' }),
  )
  try {
    if (bitmap.width !== bitmap.height || bitmap.width < 2 || bitmap.width > MAX_GRID_SIDE) {
      throw new Error('不支持的地形图片尺寸')
    }
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : createCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法创建 DEM RGB 解码画布')
    context.drawImage(bitmap, 0, 0)
    const rgba = context.getImageData(0, 0, bitmap.width, bitmap.height).data
    return decodeDemRgbTerrain(new Uint8Array(rgba.buffer))
  } finally {
    bitmap.close()
  }
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  if (typeof document === 'undefined') {
    throw new Error('当前环境不支持 DEM RGB 解码画布')
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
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
    d: pitchScale(view) * scale * sine / (TILE_EXTENT * count),
    e: pitchScale(view) * scale * cosine / (TILE_EXTENT * count),
    f: viewport.height / 2 + pitchScale(view) * (baseX * sine + baseY * cosine),
  }
}

function checkedBudget(value: number | undefined, fallback: number): number {
  const budget = value ?? fallback
  if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError('瓦片预算必须是正整数')
  return budget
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
