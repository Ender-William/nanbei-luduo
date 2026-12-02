import assert from 'node:assert/strict'
import test from 'node:test'

import { PbfWriter } from 'pbf'

import { decodeVectorTile } from '../src/core/vector-tile.ts'

test('decodes a point feature from a binary MVT tile', () => {
  const data = buildPointTile()
  const layers = decodeVectorTile(data)

  assert.equal(layers.length, 1)
  assert.equal(layers[0].name, 'places')
  assert.equal(layers[0].extent, 4096)
  assert.equal(layers[0].features.length, 1)
  assert.equal(layers[0].features[0].type, 'point')
  assert.equal(layers[0].features[0].properties.name, 'Beijing')
  assert.deepEqual(layers[0].features[0].geometry, [[[2048, 2048]]])
})

test('rejects malformed vector tile input with a useful error', () => {
  assert.throws(
    () => decodeVectorTile(new Uint8Array([0xff, 0xff, 0xff])),
    /矢量瓦片/,
  )
})

function buildPointTile(): Uint8Array {
  const pbf = new PbfWriter()
  pbf.writeMessage(3, writeLayer, {
    name: 'places',
    keys: ['name'],
    values: ['Beijing'],
    geometry: [9, 4096, 4096],
  })
  return pbf.finish()
}

function writeLayer(
  layer: {
    name: string
    keys: string[]
    values: string[]
    geometry: number[]
  },
  pbf: PbfWriter,
): void {
  pbf.writeVarintField(15, 2)
  pbf.writeStringField(1, layer.name)
  pbf.writeMessage(2, writeFeature, {
    geometry: layer.geometry,
  })
  for (const key of layer.keys) {
    pbf.writeStringField(3, key)
  }
  for (const value of layer.values) {
    pbf.writeMessage(4, writeValue, value)
  }
  pbf.writeVarintField(5, 4096)
}

function writeFeature(
  feature: { geometry: number[] },
  pbf: PbfWriter,
): void {
  pbf.writeVarintField(1, 1)
  pbf.writePackedVarint(2, [0, 0])
  pbf.writeVarintField(3, 1)
  pbf.writePackedVarint(4, feature.geometry)
}

function writeValue(value: string, pbf: PbfWriter): void {
  pbf.writeStringField(1, value)
}
