import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMapDataServer } from '../server.mjs'
import { buildFixtureTile } from '../fixture.mjs'

test('browsing resolves installed data by location, including overzoom and empty space', async t => {
  const root = await mkdtemp(join(tmpdir(), 'luduo-coverage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [id, bbox] of [['WEST', [-10,-10,0,10]], ['EAST', [0,-10,10,10]]]) {
    const folder = join(root, id)
    await mkdir(join(folder, 'tiles/0/0'), { recursive: true })
    await writeFile(join(folder, 'tiles/0/0/0.mvt'), buildFixtureTile())
    await writeFile(join(folder, 'manifest.json'), JSON.stringify({
      region_code: id, region_name: id, format: 'mvt', bbox, min_zoom: 0, max_zoom: 0,
      style_profile: 'default-light', package_version: 'A', search_index_version: 'A',
    }))
    await writeFile(join(folder, 'search.json'), JSON.stringify({ places: [{
      id, name: 'Park ' + id, lon: (bbox[0]+bbox[2])/2, lat: 0, category: 'park',
    }] }))
  }
  const server = createMapDataServer({ dataRoot: root }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/v1'
  const get = async path => (await fetch(base + path)).json()
  const found = await get('/search?q=Park')
  assert.deepEqual(found.results.map(p => p.region_code).sort(), ['EAST','WEST'])
  assert.equal((await fetch(base + '/search?region=WEST&q=Park')).status, 400)
  for (const [bounds, ids] of [['-2,-1,-1,1', ['WEST']], ['-1,-1,1,1', ['EAST','WEST']],
    ['20,-1,25,1', []]]) {
    const result = await get('/catalog?z=9&bbox=' + bounds)
    assert.deepEqual(result.packages.map(p => p.region_code).sort(), ids)
  }
  for (const [lon, region] of [[-1,'WEST'], [0,'EAST'], [1,'EAST'], [50,null]]) {
    const body = await get('/feature?lon=' + lon + '&lat=0&z=9')
    assert.equal(body.region_code, region)
    if (region) assert.equal(body.tile.z, 0)
    else assert.equal(body.feature, null)
  }
})
