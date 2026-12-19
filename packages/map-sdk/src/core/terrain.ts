/** 地形瓦片地址与高程数据解码。 */

import { validateTile, type TileId } from './tile.ts'

export type TerrainFormat = 'float32' | 'dem-rgb'

export function terrainTileUrl(
  baseUrl: string,
  region: string,
  tile: TileId,
  format: TerrainFormat,
  version?: string,
  tilePath?: string,
): string {
  const extension = format === 'dem-rgb' ? 'png' : 'dem'
  const base = baseUrl.replace(/\/+$/, '')
  validateTile(tile)
  const name = encodeURIComponent(region)
  const path = '/packages/' + name + '/terrain/{z}/{x}/{y}.' + extension
  if (tilePath?.trim()) {
    const template = tilePath.trim().replaceAll('{region}', name).replaceAll('{region_code}', name)
    const canonical = '/v1' + path
    const rawRegion = '/v1/packages/' + region + '/terrain/{z}/{x}/{y}.' + extension
    if (template !== canonical && template !== rawRegion && template !== base + path) {
      throw new Error('地形路径与区域或格式不匹配')
    }
  }
  const expanded = path.replace('{z}', String(tile.z)).replace('{x}', String(tile.x))
    .replace('{y}', String(tile.y))
  const query = version?.trim() ? '?v=' + encodeURIComponent(version.trim()) : ''
  return base + expanded + query
}

export function decodeFloat32Terrain(data: ArrayBuffer | Uint8Array): Float32Array {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
    throw new Error('terrain float32 数据长度不合法')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const values = new Float32Array(bytes.byteLength / 4)
  for (let index = 0; index < values.length; index += 1) {
    values[index] = view.getFloat32(index * 4, true)
  }
  return values
}

export function decodeDemRgbTerrain(rgba: Uint8Array): Float32Array {
  if (rgba.byteLength === 0 || rgba.byteLength % 4 !== 0) {
    throw new Error('terrain RGB 数据长度不合法')
  }
  const values = new Float32Array(rgba.byteLength / 4)
  for (let index = 0; index < values.length; index += 1) {
    const offset = index * 4
    const encoded = rgba[offset] * 256 * 256
      + rgba[offset + 1] * 256
      + rgba[offset + 2]
    values[index] = encoded * 0.1 - 10_000
  }
  return values
}
