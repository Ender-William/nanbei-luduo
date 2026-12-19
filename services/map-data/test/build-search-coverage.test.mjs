/** 共用大范围 PBF 时，地址和缓冲区中的地名都必须受包边界约束。 */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import vtpbf from 'vt-pbf'

test('new SQLite and JSON indexes contain only names and addresses inside the package', t => {
  const root = mkdtempSync(join(tmpdir(), 'luduo-search-clip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = { region_code: 'AA', package_version: 'one', max_zoom: 0, bbox: [-1, -1, 1, 1] }
  mkdirSync(join(root, 'tiles/0/0'), { recursive: true })
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest))
  const places = [{ id: 1, type: 1, geometry: [[2048, 2048]], tags: { name: 'Town' } },
    { id: 2, type: 1, geometry: [[2100, 2048]], tags: { name: 'Outside' } }]
  writeFileSync(join(root, 'tiles/0/0/0.mvt'), vtpbf.fromGeojsonVt({ place: { features: places } }))
  const addresses = join(root, 'addresses.json')
  writeFileSync(addresses, JSON.stringify([{ name: 'Road 1', lon: 1, lat: -1 }, { name: 'Lost', lon: 2, lat: 0 }]))
  execFileSync(process.execPath, [fileURLToPath(new URL('../tools/build-search-index.mjs', import.meta.url)),
    '--package', root, '--addresses', addresses], { windowsHide: true })
  const index = JSON.parse(readFileSync(join(root, 'search.json'), 'utf8'))
  assert.deepEqual(index.places.map(p => p.name).sort(), ['Road 1', 'Town'])
  const db = new DatabaseSync(join(root, 'search.sqlite'), { readOnly: true })
  try {
    assert.deepEqual(db.prepare('SELECT name FROM places ORDER BY name').all().map(p => p.name), ['Road 1', 'Town'])
  } finally { db.close() }
})
