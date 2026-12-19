import { PbfWriter } from 'pbf'

export function buildFixtureTile() {
  const pbf = new PbfWriter()
  pbf.writeMessage(3, writeLayer, {
    name: 'fixture',
    features: [
      { type: 3, kind: 'park', geometry: polygonGeometry() },
      { type: 2, kind: 'road', geometry: lineGeometry() },
      { type: 1, kind: 'poi', geometry: [9, 4096, 4096] },
    ],
  })
  return pbf.finish()
}

/** 合法但没有任何要素的 MVT，用于区域包边缘/空瓦片。 */
export function buildEmptyTile() {
  const pbf = new PbfWriter()
  pbf.writeMessage(3, writeEmptyLayer)
  return pbf.finish()
}

function writeEmptyLayer(_layer, pbf) {
  pbf.writeVarintField(15, 2)
  pbf.writeStringField(1, 'empty')
  pbf.writeVarintField(5, 4096)
}

function writeLayer(layer, pbf) {
  pbf.writeVarintField(15, 2)
  pbf.writeStringField(1, layer.name)
  for (const feature of layer.features) {
    pbf.writeMessage(2, writeFeature, feature)
  }
  pbf.writeStringField(3, 'kind')
  for (const feature of layer.features) {
    pbf.writeMessage(4, writeValue, feature.kind)
  }
  pbf.writeVarintField(5, 4096)
}

function writeFeature(feature, pbf) {
  pbf.writeVarintField(1, feature.type)
  pbf.writePackedVarint(2, [0, featureKindIndex(feature.kind)])
  pbf.writeVarintField(3, feature.type)
  pbf.writePackedVarint(4, feature.geometry)
}

function writeValue(value, pbf) {
  pbf.writeStringField(1, value)
}

function featureKindIndex(kind) {
  return ['park', 'road', 'poi'].indexOf(kind)
}

function polygonGeometry() {
  return [
    9, 2048, 2048,
    26, 4096, 0, 0, 4096, 4095, 0,
    15,
  ]
}

function lineGeometry() {
  return [
    9, 1024, 1024,
    26, 3000, 1000, 1000, 3000, 1000, -1000,
  ]
}
