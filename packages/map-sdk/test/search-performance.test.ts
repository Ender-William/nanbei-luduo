import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MapSearchIndex,
  type SearchPlace,
} from '../src/core/search-index.ts'

test('local OSM text search stays under 100ms p95 on a 20k record index', () => {
  const places = Array.from({ length: 20_000 }, (_, index) => ({
    id: `place-${index}`,
    name: `北京地点 ${index}`,
    aliases: [`Beijing Place ${index}`],
    category: index % 2 === 0 ? 'tourism' : 'hospital',
    address: '北京市',
    lon: 116.4074,
    lat: 39.9042,
  } satisfies SearchPlace))
  const index = new MapSearchIndex(places)
  const queries = [
    '北京 1', '北京 7', '北京 99', 'beijing 20', '医院',
    '北京地点 123', 'beijing place 8', '北京 456', 'tourism', 'hospital',
  ]

  for (const query of queries) index.search({ query, limit: 10 })
  const samples: number[] = []
  for (const query of queries) {
    const started = performance.now()
    index.search({ query, limit: 10 })
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  const p95 = samples[Math.floor(samples.length * 0.95) - 1]

  assert.ok(p95 < 100, `search p95=${p95.toFixed(2)}ms`)
})
