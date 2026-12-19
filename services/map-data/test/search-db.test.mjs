import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  openSearchDatabase,
  SEARCH_META_FORMAT,
} from '../search-db.mjs'
import { writeSearchDatabase } from '../tools/search-index-db.mjs'

const PLACES = [
  {
    id: 'place-beijing',
    name: '北京',
    aliases: ['Beijing', 'Peking'],
    category: 'tourism',
    address: '北京市',
    lon: 116.4074,
    lat: 39.9042,
    layer: 'place',
    source_class: 'city',
    rank: 1,
  },
  {
    id: 'poi-park',
    name: '测试公园',
    aliases: ['Test Park'],
    category: 'tourism',
    address: '测试路 1 号',
    lon: 104,
    lat: 25,
    layer: 'poi',
    source_class: 'park',
    rank: 0,
  },
  {
    id: 'address-1',
    name: '11 Rue Grimaldi',
    aliases: ['Rue Grimaldi', 'Monaco'],
    category: 'other',
    address: '11 Rue Grimaldi',
    lon: 7.425,
    lat: 43.735,
    layer: 'address',
    source_class: 'address',
    rank: 0,
  },
]

async function withIndex(run) {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-search-db-'))
  const path = join(root, 'search.sqlite')
  writeSearchDatabase(path, {
    regionCode: 'test-region',
    packageVersion: 'v1',
    indexVersion: 'index-v1',
    places: PLACES,
  })
  try {
    await run(path)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('SQLite FTS5 supports Chinese prefix and English alias search', async () => {
  await withIndex(async (path) => {
    const index = openSearchDatabase(path)
    try {
      assert.equal(index.indexVersion(), 'index-v1')
      assert.equal(index.search({ query: '北' }).results[0].name, '北京')
      assert.equal(index.search({ query: 'bei' }).results[0].name, '北京')
      assert.equal(
        index.search({ query: 'test', category: 'tourism' })
          .results[0].name,
        '测试公园',
      )
    } finally {
      index.close()
    }
  })
})

test('SQLite search filters bbox and sorts by distance', async () => {
  await withIndex(async (path) => {
    const index = openSearchDatabase(path)
    try {
      const inside = index.search({
        query: 'ru',
        bbox: [7, 43, 8, 44],
        center: [7.42, 43.73],
        sort: 'distance',
      })
      assert.equal(inside.results.length, 1)
      assert.equal(inside.results[0].name, '11 Rue Grimaldi')
      assert.ok(inside.results[0].distance_km < 1)

      const outside = index.search({
        query: 'ru',
        bbox: [0, 0, 1, 1],
      })
      assert.equal(outside.results.length, 0)
    } finally {
      index.close()
    }
  })
})

test('SQLite search browses category and falls back to substring', async () => {
  await withIndex(async (path) => {
    const index = openSearchDatabase(path)
    try {
      const tourism = index.search({
        query: '',
        category: 'tourism',
        limit: 10,
      })
      assert.equal(tourism.results.length, 2)
      assert.equal(index.search({ query: 'ijing' }).results[0].name, '北京')
    } finally {
      index.close()
    }
  })
})

test('a corrupt search database is rejected with a clear error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pseudos-search-bad-'))
  const path = join(root, 'search.sqlite')
  await writeFile(path, 'not a sqlite database')
  try {
    assert.throws(
      () => openSearchDatabase(path),
      (error) => error.code === 'MAP_DATA_SEARCH_500',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('search database metadata advertises the stable format', async () => {
  await withIndex(async (path) => {
    const index = openSearchDatabase(path)
    try {
      assert.equal(index.meta.format, SEARCH_META_FORMAT)
      assert.equal(index.meta.schema_version, '1')
      assert.equal(index.meta.entry_count, '3')
    } finally {
      index.close()
    }
  })
})

test('search database keeps a bounded 16 MiB page cache', async () => {
  await withIndex(async (path) => {
    const index = openSearchDatabase(path)
    try {
      const row = index.db.prepare('PRAGMA cache_size').get()
      assert.equal(Number(row.cache_size), -16384)
    } finally {
      index.close()
    }
  })
})
