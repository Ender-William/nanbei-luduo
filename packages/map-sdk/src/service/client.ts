/** Browser client for the versioned map-data read API. */

import { terrainTileUrl, type TerrainFormat } from '../core/terrain.ts'
import type { TileId } from '../core/tile.ts'
import { isRecord, matchesResponse } from './response.ts'

export interface RegionManifest {
  region_code: string
  region_name: string
  package_version: string
  style_profile: string
  min_zoom: number
  max_zoom: number
  bbox: readonly [number, number, number, number]
  style_profiles?: readonly string[]
  vector_layers?: readonly string[]
  /** 读取服务支持按需传输独立 MVT 图层。省略时读取完整瓦片。 */
  layer_filter?: boolean
  layer_min_zoom?: Readonly<Record<string, number>>
  terrain?: TerrainCapability
  attribution?: string
  format?: 'mvt' | 'pseudos-vector'
  tile_path?: string
  tile_count?: number
  total_bytes?: number
  search_format?: 'json' | 'sqlite-fts5'
  search_index_version?: string
  search_entries?: number
}

export interface CatalogQuery {
  bbox?: readonly [number, number, number, number]
  /** 目录查询使用服务端的 z 参数，zoom 是更易读的 SDK 别名。 */
  z?: number
  zoom?: number
}

/** 地图服务客户端的传输和鉴权配置。 */
export interface MapDataClientOptions {
  fetchImpl?: typeof fetch
  token?: string | null
  headers?: HeadersInit
}

export interface MapServiceHealth {
  service: string
  status: string
  version?: string
  packages?: number
  render_mode?: string
  vector_only?: boolean
  checks?: Record<string, string>
}

/** 可由宿主识别的地图服务请求错误。 */
export class MapDataError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>
  readonly correlationId: string | null

  constructor(
    message: string,
    options: {
      status: number
      code?: string
      details?: Record<string, unknown>
      correlationId?: string | null
    },
  ) {
    super(message)
    this.name = 'MapDataError'
    this.status = options.status
    this.code = options.code ?? `MAP_DATA_HTTP_${options.status}`
    this.details = options.details ?? {}
    this.correlationId = options.correlationId ?? null
  }
}

export type TerrainCapability =
  | { enabled: false }
  | {
    enabled: true
    format: 'float32' | 'dem-rgb'
    tile_path: string
    min_zoom: number
    max_zoom: number
  }

export interface VectorLayerDescriptor {
  id: string
  label: string
  source: 'mvt'
  required_properties: readonly string[]
}

export interface RegionCapabilities {
  style_profiles: readonly string[]
  vector_layers: readonly string[]
  terrain: TerrainCapability
}

export interface PlaceQuery {
  q?: string
  category?: string
  bbox?: readonly [number, number, number, number]
  lon?: number
  lat?: number
  limit?: number
  sort?: 'distance'
}

export interface Place {
  id: string
  name: string
  lon: number
  lat: number
  category: string
  region_code?: string
  region_name?: string
  address?: string
  aliases?: readonly string[]
  layer?: string
  source_class?: string
  rank?: number
  distance_km?: number
}

/** 只读服务返回的跨包检索结果，早期实现可能仅返回 results。 */
export interface PlaceQueryResult {
  provider?: string
  scope?: string
  index_version?: string
  results: Place[]
}

export interface FeatureQuery {
  lon: number
  lat: number
  z: number
  tolerance?: number
}

/** 坐标查询命中的 MVT 要素。属性值已经过读取服务的标量过滤。 */
export interface MapDataFeature extends Record<string, unknown> {
  id: string
  layer: string
  geometry_type: 'Point' | 'LineString' | 'Polygon'
  properties: Record<string, string | number | boolean | null>
  tile: TileId
}

export interface FeatureQueryResult {
  provider: string
  region_code: string | null
  package_version: string | null
  style?: string
  tile: TileId | null
  query?: {
    lon: number
    lat: number
    tolerance: number
  }
  feature: MapDataFeature | null
}

export class MapDataClient {
  readonly baseUrl: string
  readonly fetchImpl: typeof fetch
  readonly token: string | null
  readonly headers: Headers

  constructor(
    baseUrl = '/v1',
    fetchOrOptions: typeof fetch | MapDataClientOptions = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    const options = typeof fetchOrOptions === 'function'
      ? { fetchImpl: fetchOrOptions }
      : fetchOrOptions
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.token = options.token ?? null
    this.headers = new Headers(options.headers)
  }

  async catalog(init?: RequestInit): Promise<RegionManifest[]>
  async catalog(query: CatalogQuery, init?: RequestInit): Promise<RegionManifest[]>
  async catalog(
    queryOrInit: CatalogQuery | RequestInit = {},
    init?: RequestInit,
  ): Promise<RegionManifest[]> {
    const query = isCatalogQuery(queryOrInit) ? queryOrInit : undefined
    const request = init ?? (isCatalogQuery(queryOrInit) ? undefined : queryOrInit)
    const path = appendCatalogQuery('/catalog', query)
    const body = await this.read<{ packages: RegionManifest[] }>(
      path,
      undefined,
      request,
    )
    return body.packages
  }

  /** 读取指定区域的完整 manifest。 */
  manifest(region: string, init?: RequestInit): Promise<RegionManifest> {
    return this.read(
      `/packages/${encodeURIComponent(region)}/manifest`,
      undefined,
      init,
    )
  }

  capabilities(region: string, init?: RequestInit): Promise<RegionCapabilities> {
    return this.read(
      `/packages/${encodeURIComponent(region)}/capabilities`,
      undefined,
      init,
    )
  }

  layers(
    region: string,
    init?: RequestInit,
  ): Promise<{ layers: VectorLayerDescriptor[] }> {
    return this.read(
      `/packages/${encodeURIComponent(region)}/layers`,
      undefined,
      init,
    )
  }

  async terrainTile(
    region: string,
    tile: TileId,
    format: TerrainFormat,
    version?: string,
    init?: RequestInit,
  ): Promise<ArrayBuffer | null> {
    const response = await this.request(
      terrainTileUrl(this.baseUrl, region, tile, format, version),
      { cache: 'no-cache', ...init },
    )
    if (response.status === 404) return null
    if (!response.ok) throw await this.toError(response, '地形服务请求失败')
    return response.arrayBuffer()
  }

  /** 读取服务存活状态。 */
  health(init?: RequestInit): Promise<MapServiceHealth> {
    return this.readServiceStatus('/healthz', init)
  }

  /** 读取服务和地图目录的就绪状态。 */
  ready(init?: RequestInit): Promise<MapServiceHealth> {
    return this.readServiceStatus('/readyz', init)
  }

  search(query: PlaceQuery, init?: RequestInit): Promise<PlaceQueryResult> {
    return this.read('/search', query, init)
  }

  feature(
    query: FeatureQuery,
    init?: RequestInit,
  ): Promise<FeatureQueryResult> {
    return this.read<FeatureQueryResult>(
      '/feature',
      query,
      init,
    )
  }

  /** Connection settings for a map that discovers installed coverage itself. */
  mapOptions() {
    return {
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      token: this.token,
      headers: this.headers,
    }
  }

  private async read<T>(path: string, body?: object, request?: RequestInit): Promise<T> {
    let init: RequestInit
    if (body) {
      const headers = new Headers(request?.headers)
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json')
      }
      init = {
        ...request,
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }
    } else {
      init = { cache: 'no-cache', ...request }
    }
    const response = await this.request(this.baseUrl + path, init)
    if (!response.ok) throw await this.toError(response, '地图服务请求失败')
    return this.parse<T>(response, path, request?.signal)
  }

  private async readServiceStatus(path: string, init?: RequestInit) {
    const response = await this.request(this.serviceUrl(path), {
      cache: 'no-cache',
      ...init,
    })
    if (!response.ok) throw await this.toError(response, '地图服务状态检查失败')
    return this.parse<MapServiceHealth>(response, path, init?.signal)
  }

  private serviceUrl(path: string): string {
    return this.baseUrl.replace(/\/v1$/, '') + path
  }

  private async request(input: string, init: RequestInit = {}) {
    const headers = new Headers(this.headers)
    new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    if (this.token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${this.token}`)
    }
    init.signal?.throwIfAborted()
    try {
      const response = await this.fetchImpl(input, { ...init, headers })
      init.signal?.throwIfAborted()
      return response
    } catch (error) {
      preserveCancellation(error, init.signal)
      if (error instanceof MapDataError) throw error
      throw new MapDataError('无法连接地图服务', { status: 0, code: 'MAP_DATA_NETWORK' })
    }
  }

  private async parse<T>(response: Response, path: string, signal?: AbortSignal | null): Promise<T> {
    try {
      const data: unknown = await response.json()
      signal?.throwIfAborted()
      if (matchesResponse(path, data)) return data as T
    } catch (error) {
      preserveCancellation(error, signal)
    }
    throw new MapDataError('地图服务返回的数据格式不正确', {
      status: response.status,
      code: 'MAP_DATA_INVALID_RESPONSE',
      correlationId: response.headers.get('x-correlation-id'),
    })
  }

  private async toError(response: Response, fallback: string): Promise<MapDataError> {
    const payload = await response.json().catch(error => {
      preserveCancellation(error)
      return null
    })
    const error = payload?.error
    return new MapDataError(typeof error?.message === 'string' ? error.message : `${fallback} HTTP ${response.status}`, {
      status: response.status,
      code: typeof error?.code === 'string' ? error.code : undefined,
      details: isRecord(error?.details) ? error.details : {},
      correlationId: response.headers.get('x-correlation-id'),
    })
  }
}

function preserveCancellation(error: unknown, signal?: AbortSignal | null): void {
  signal?.throwIfAborted()
  if (isRecord(error) && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
}

function isCatalogQuery(value: CatalogQuery | RequestInit): value is CatalogQuery {
  return 'bbox' in value || 'z' in value || 'zoom' in value
}

function appendCatalogQuery(path: string, query?: CatalogQuery): string {
  if (!query) return path
  const params = new URLSearchParams()
  if (query.bbox) params.set('bbox', query.bbox.join(','))
  const zoom = query.z ?? query.zoom
  if (zoom !== undefined) params.set('z', String(zoom))
  const encoded = params.toString()
  return encoded ? `${path}?${encoded}` : path
}
