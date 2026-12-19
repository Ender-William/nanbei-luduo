import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { VectorTile } from '@mapbox/vector-tile'
import { PbfReader } from 'pbf'
import vtpbf from 'vt-pbf'

import {
  trimProperties,
  trimTile,
  trimTileBytes,
  trimMbtiles,
} from '../tools/trim-mbtiles.mjs'

test('property trimming keeps rendering, retrieval and detail fields', () => {
  assert.deepEqual(
    trimProperties({
      class: 'restaurant',
      subclass: 'food',
      name: 'A',
      'name:zh': '甲',
      rank: 2,
      address: 'Main 1',
      surface: 'asphalt',
      oneway: 'yes',
      route: 'hiking',
      network: 'lcn',
      sac_scale: 'mountain_hiking',
      bicycle: 'designated',
      foot: 'yes',
      access: 'permissive',
      colour: '#ff0000',
      operator: 'Metro',
      station: 'subway',
      unrelated: 'unused',
    }),
    {
      class: 'restaurant',
      subclass: 'food',
      name: 'A',
      'name:zh': '甲',
      rank: 2,
      address: 'Main 1',
      surface: 'asphalt',
      oneway: 'yes',
      route: 'hiking',
      network: 'lcn',
      sac_scale: 'mountain_hiking',
      bicycle: 'designated',
      foot: 'yes',
      access: 'permissive',
      colour: '#ff0000',
      operator: 'Metro',
      station: 'subway',
    },
  )
})

test('trimmed MVT round-trips geometry and only allowed properties', () => {
  const raw = vtpbf({
    layers: {
      poi: {
        name: 'poi',
        version: 2,
        extent: 4096,
        length: 1,
        feature: () => ({
          id: 7,
          type: 1,
          properties: {
            class: 'restaurant',
            name: 'A',
            surface: 'asphalt',
            oneway: 'yes',
          },
          loadGeometry: () => [[{ x: 10, y: 20 }]],
        }),
      },
    },
  })
  const result = trimTileBytes(Buffer.from(raw))
  assert.ok(result.after > 0)
  assert.equal(result.removed, 0)
  const decoded = new VectorTile(new PbfReader(result.data))
  const feature = decoded.layers.poi.feature(0)
  assert.deepEqual({ ...feature.properties }, {
    class: 'restaurant',
    name: 'A',
      surface: 'asphalt',
      oneway: 'yes',
  })
  assert.equal(feature.id, 7)
  assert.equal(feature.loadGeometry()[0][0].x, 10)
})

test('trimTile preserves layer metadata and feature count', () => {
  const { tile, removed } = trimTile({
    layers: {
      place: {
        name: 'place',
        version: 2,
        extent: 4096,
        length: 1,
        feature: () => ({
          id: 1,
          type: 1,
          properties: { name: 'X', capital: true, odd: 1 },
          loadGeometry: () => [[{ x: 1, y: 1 }]],
        }),
      },
    },
  })
  assert.equal(removed, 1)
  assert.equal(tile.layers.place.extent, 4096)
  assert.equal(tile.layers.place.length, 1)
  assert.deepEqual(tile.layers.place.feature(0).properties, {
    name: 'X',
    capital: true,
  })
})

test('trimMbtiles trims distinct images behind the standard tiles view', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pseudos-trim-'))
  const input = join(dir, 'input.mbtiles')
  const output = join(dir, 'output.mbtiles')
  try {
    const raw = Buffer.from(vtpbf({
      layers: {
        poi: {
          name: 'poi',
          version: 2,
          extent: 4096,
          length: 1,
          feature: () => ({
            id: 9,
            type: 1,
            properties: { class: 'restaurant', surface: 'asphalt' },
            loadGeometry: () => [[{ x: 3, y: 4 }]],
          }),
        },
      },
    }))
    const db = new DatabaseSync(input)
    db.exec(`
      CREATE TABLE map (
        zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_id TEXT
      );
      CREATE TABLE images (tile_id TEXT, tile_data BLOB);
      CREATE VIEW tiles AS
        SELECT map.zoom_level AS zoom_level,
               map.tile_column AS tile_column,
               map.tile_row AS tile_row,
               images.tile_data AS tile_data
        FROM map JOIN images ON images.tile_id = map.tile_id;
      INSERT INTO map VALUES (12, 1, 2, 'img-1'), (13, 2, 4, 'img-1');
    `)
    db.prepare('INSERT INTO images VALUES (?, ?)').run('img-1', raw)
    db.close()

    const stats = trimMbtiles(input, output)
    assert.equal(stats.tiles, 2)
    assert.equal(stats.storedImages, 1)
    assert.equal(stats.removed, 0)

    const trimmed = new DatabaseSync(output, { readOnly: true })
    const images = trimmed.prepare('SELECT tile_data FROM images').all()
    assert.equal(images.length, 1)
    const decoded = new VectorTile(new PbfReader(images[0].tile_data))
    assert.deepEqual(
      { ...decoded.layers.poi.feature(0).properties },
      { class: 'restaurant', surface: 'asphalt' },
    )
    trimmed.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
