/** Browser client for the versioned map-data read API. */

export interface RegionManifest {
  region_code: string
  region_name: string
  package_version: string
  style_profile: string
  min_zoom: number
  max_zoom: number
  bbox: readonly [number, number, number, number]
  attribution?: string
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
  address?: string
}

export class MapDataClient {
  readonly baseUrl: string
  readonly fetchImpl: typeof fetch

  constructor(baseUrl = '/v1', fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
  }

  async catalog(init?: RequestInit): Promise<RegionManifest[]> {
    const body = await this.read<{ packages: RegionManifest[] }>('/catalog', undefined, init)
    return body.packages
  }

  search(query: PlaceQuery): Promise<{ results: Place[] }> {
    return this.read('/search', query)
  }

  feature(query: { lon: number; lat: number; z: number; tolerance?: number }) {
    return this.read<{ feature: Record<string, unknown> | null }>('/feature', query)
  }

  /** Connection settings for a map that discovers installed coverage itself. */
  mapOptions() {
    return { baseUrl: this.baseUrl, fetchImpl: this.fetchImpl }
  }

  private async read<T>(path: string, body?: object, request?: RequestInit): Promise<T> {
    const init: RequestInit = body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : { cache: 'no-cache', ...request }
    const response = await this.fetchImpl(this.baseUrl + path, init)
    if (!response.ok) {
      const detail = await response.json().catch(() => null)
      throw new Error(detail?.error?.message ?? ('地图服务 HTTP ' + response.status))
    }
    return response.json() as Promise<T>
  }
}
