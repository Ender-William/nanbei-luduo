/** 地图资源按底图优先级排队。旧服务保持一次读取完整 MVT 的行为。 */
import { packageTileUrl } from './tile.ts'
import type { CoveredVectorTile } from './tile-coverage.ts'
import type { MapLayerId, MapLayerVisibility } from '../style/layer-mode.ts'

const LAYER_IDS: Readonly<Record<string, MapLayerId>> = {
  hiking_routes: 'hiking', cycling_routes: 'cycling', transit: 'subway', subway: 'subway',
}

export interface TileResource {
  key: string
  owner: CoveredVectorTile
  layer?: string
}

export function planTileResources(
  tiles: readonly CoveredVectorTile[],
  visibility: MapLayerVisibility,
): TileResource[] {
  const base: TileResource[] = []
  const thematic: TileResource[] = []
  for (const owner of tiles) {
    const { source, key, tile } = owner
    const available = source.selectableLayers?.filter(id => Object.hasOwn(LAYER_IDS, id))
    if (!available?.length) {
      base.push({ key, owner })
      continue
    }
    base.push({ key, owner, layer: 'base' })
    for (const layer of new Set(available)) {
      if (!visibility[LAYER_IDS[layer]] || tile.z < (source.layerMinZoom?.[layer] ?? 0)) continue
      thematic.push({ key: key + '#' + layer, owner, layer })
    }
  }
  return [...base, ...thematic]
}

export function resourceUrl(baseUrl: string, { owner, layer }: TileResource): string {
  const { tile, source } = owner
  const url = packageTileUrl(baseUrl, source.style, tile, source)
  return layer ? url + (url.includes('?') ? '&' : '?') + 'layers=' + encodeURIComponent(layer) : url
}
