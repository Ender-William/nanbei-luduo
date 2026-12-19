/**
 * 搜索结果覆盖层的纯数据构造。
 *
 * 搜索结果始终留在本地渲染链路中；这里只生成浏览器 GeoJSON，
 * 不包含 provider 请求，也不会回写地图数据源。
 */

const MAX_WEB_MERCATOR_LATITUDE = 85.0511287798066

export interface SearchHighlightPoint {
  id?: string
  lon: number
  lat: number
  label?: string
  region?: string
}

export interface SearchHighlightFeature {
  type: 'Feature'
  geometry: {
    type: 'Point'
    coordinates: [number, number]
  }
  properties: {
    id: string
    label: string
    region: string
    active: boolean
  }
}

export interface SearchHighlightCollection {
  type: 'FeatureCollection'
  features: SearchHighlightFeature[]
}

export interface ProjectedSearchHighlight {
  id: string
  x: number
  y: number
  active: boolean
}

export interface SearchHighlightViewport {
  width: number
  height: number
  /** 视口外仍保留的像素边距，避免圆形描边在边缘被截断。 */
  margin?: number
}

function isRenderablePoint(point: SearchHighlightPoint): boolean {
  return Number.isFinite(point.lon)
    && Number.isFinite(point.lat)
    && point.lon >= -180
    && point.lon <= 180
    && Math.abs(point.lat) <= MAX_WEB_MERCATOR_LATITUDE
}

/**
 * 构造搜索结果点集合；非法坐标被忽略，重复 id 只保留首项。
 *
 * @param points 本地搜索结果，坐标为 WGS84。
 * @param activeId 当前选中结果 id；为空时所有点均为普通状态。
 */
export function buildSearchHighlightCollection(
  points: readonly SearchHighlightPoint[],
  activeId: string | null = null,
): SearchHighlightCollection {
  const seen = new Set<string>()
  const features: SearchHighlightFeature[] = []
  for (const point of points) {
    if (!isRenderablePoint(point)) continue
    const id = point.id?.trim()
      || `${point.lon.toFixed(6)}:${point.lat.toFixed(6)}`
    if (seen.has(id)) continue
    seen.add(id)
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [point.lon, point.lat],
      },
      properties: {
        id,
        label: point.label ?? '',
        region: point.region ?? '',
        active: id === activeId,
      },
    })
  }
  return { type: 'FeatureCollection', features }
}

/**
 * 把本地搜索结果投影为屏幕坐标点，并裁剪视口外的点。
 *
 * `project` 由渲染器提供（通常使用当前相机），本函数保持纯数据，
 * 便于在无 WebGL 的 Node 测试中验证坐标、去重和 active 语义。
 */
export function projectSearchHighlights(
  points: readonly SearchHighlightPoint[],
  activeId: string | null,
  project: (
    lon: number,
    lat: number,
  ) => readonly [number, number] | null,
  viewport?: SearchHighlightViewport,
): ProjectedSearchHighlight[] {
  const collection = buildSearchHighlightCollection(points, activeId)
  const margin = Math.max(0, Number(viewport?.margin ?? 24) || 0)
  const hasBounds = Boolean(
    viewport
    && Number.isFinite(viewport.width)
    && Number.isFinite(viewport.height)
    && viewport.width > 0
    && viewport.height > 0,
  )
  const projected: ProjectedSearchHighlight[] = []
  for (const feature of collection.features) {
    const [lon, lat] = feature.geometry.coordinates
    const screen = project(lon, lat)
    if (!screen) continue
    const [x, y] = screen
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    if (hasBounds && viewport) {
      if (
        x < -margin
        || y < -margin
        || x > viewport.width + margin
        || y > viewport.height + margin
      ) {
        continue
      }
    }
    projected.push({
      id: feature.properties.id,
      x,
      y,
      active: feature.properties.active,
    })
  }
  return projected
}
