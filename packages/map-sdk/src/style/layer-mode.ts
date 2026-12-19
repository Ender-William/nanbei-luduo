/** 地图主题图层的可选显示状态与 MVT 图层过滤。 */

import type { VectorTileLayer } from '../core/vector-tile.ts'

export type MapLayerId = 'hiking' | 'cycling' | 'subway'

export interface MapLayerVisibility {
  hiking: boolean
  cycling: boolean
  subway: boolean
}

export const DEFAULT_MAP_LAYER_VISIBILITY: MapLayerVisibility = {
  hiking: false,
  cycling: false,
  subway: false,
}

const OPTIONAL_LAYER_IDS: Readonly<Record<string, MapLayerId>> = {
  hiking_routes: 'hiking',
  cycling_routes: 'cycling',
  transit: 'subway',
  subway: 'subway',
}

export function normalizeMapLayerVisibility(
  value: Partial<MapLayerVisibility> = {},
): MapLayerVisibility {
  return {
    hiking: value.hiking ?? DEFAULT_MAP_LAYER_VISIBILITY.hiking,
    cycling: value.cycling ?? DEFAULT_MAP_LAYER_VISIBILITY.cycling,
    subway: value.subway ?? DEFAULT_MAP_LAYER_VISIBILITY.subway,
  }
}

export function filterVectorTileLayers(
  layers: readonly VectorTileLayer[],
  visibility: MapLayerVisibility,
): VectorTileLayer[] {
  return layers.flatMap((layer) => {
    const optionalLayer = OPTIONAL_LAYER_IDS[layer.name]
    if (optionalLayer && !visibility[optionalLayer]) return []
    if (layer.name !== 'railway' || visibility.subway) return [layer]
    const features = layer.features.filter((feature) =>
      String(feature.properties.subclass || '').toLocaleLowerCase() !== 'subway')
    return [{ ...layer, features }]
  })
}
