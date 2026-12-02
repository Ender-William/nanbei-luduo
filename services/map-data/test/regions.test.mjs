import assert from 'node:assert/strict'
import test from 'node:test'

import { loadRegionCatalog } from '../regions.mjs'
import { createMapDataServer } from '../server.mjs'

test('Organic Maps region metadata is complete and internally consistent', () => {
  const catalog = loadRegionCatalog()
  assert.equal(catalog.revision, 260714)
  assert.ok(catalog.entries.length >= 1000)
  const codes = new Set(catalog.entries.map((row) => row.code))
  assert.equal(codes.size, catalog.entries.length)
  for (const row of catalog.entries) {
    if (row.parentCode) assert.ok(codes.has(row.parentCode), row.code)
  }
  const byCode = new Map(catalog.entries.map((row) => [row.code, row]))
  assert.equal(byCode.get('AD')?.name_en, 'Andorra')
  assert.equal(byCode.get('MC')?.name, '摩纳哥')
  assert.equal(byCode.get('US')?.name_en, 'United States of America')
  assert.equal(byCode.get('US_TEXAS')?.name_en, 'Texas')
  assert.equal(byCode.get('US_CALIFORNIA')?.name, '加利福尼亚州')
})

test('map-data exposes the metadata catalog without map packages', async () => {
  const server = createMapDataServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/catalog/regions`,
    )
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /application\/json/)
    const body = await response.json()
    assert.equal(body.revision, 260714)
    assert.ok(body.entries.length >= 1000)
    assert.equal(body.attribution.includes('.mwm'), true)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    )
  }
})
