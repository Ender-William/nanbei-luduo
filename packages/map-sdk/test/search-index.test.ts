import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MapSearchIndex,
  ORGANIC_MAP_CATEGORIES,
  type SearchPlace,
} from '../src/core/search-index.ts'

const PLACES: SearchPlace[] = [
  {
    id: 'beijing',
    name: '北京',
    aliases: ['Beijing', '北京市'],
    category: 'tourism',
    address: '北京市',
    lon: 116.4074,
    lat: 39.9042,
  },
  {
    id: 'shanghai-hospital',
    name: '上海医院',
    aliases: ['Shanghai Hospital'],
    category: 'hospital',
    address: '上海市',
    lon: 121.4737,
    lat: 31.2304,
  },
  {
    id: 'beijing-cafe',
    name: '北京咖啡',
    aliases: ['Beijing Cafe'],
    category: 'eat',
    address: '北京市',
    lon: 116.41,
    lat: 39.91,
  },
]

test('search finds a Chinese name and an English alias', () => {
  const index = new MapSearchIndex(PLACES)

  assert.equal(index.search({ query: '北京', limit: 5 })[0].id, 'beijing')
  assert.equal(index.search({ query: 'Beijing', limit: 5 })[0].id, 'beijing')
  assert.equal(index.search({ query: '北京市', limit: 5 })[0].id, 'beijing')
})

test('category search only returns the requested category', () => {
  const index = new MapSearchIndex(PLACES)
  const results = index.search({ category: 'hospital', limit: 10 })

  assert.deepEqual(results.map((row) => row.id), ['shanghai-hospital'])
  assert.equal(results[0].categoryLabel, '医院')
})

test('viewport scope filters out places outside its bbox', () => {
  const index = new MapSearchIndex(PLACES)
  const results = index.search({
    query: '北京',
    scope: [116, 39, 117, 40],
    limit: 10,
  })

  assert.deepEqual(results.map((row) => row.id), ['beijing', 'beijing-cafe'])
})

test('the directory exposes the 22 index-backed Organic Maps-style categories', () => {
  assert.equal(ORGANIC_MAP_CATEGORIES.length, 22)
  assert.equal(
    ORGANIC_MAP_CATEGORIES.find((row) => row.key === 'hospital')?.label,
    '医院',
  )
})
