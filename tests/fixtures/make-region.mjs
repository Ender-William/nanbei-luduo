/** Generate tiny redistributable regional test data and a real FTS5 index. */
import { mkdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { buildFixtureTile, buildEmptyTile } from '../../services/map-data/fixture.mjs'
import { writeSearchDatabase } from '../../services/map-data/tools/search-index-db.mjs'

const [root, region, version, bounds = '-10,-10,10,10'] = process.argv.slice(2)
const bbox = bounds.split(',').map(Number)
if (!root || !region || !version) throw Error('Usage: node make-region.mjs directory region version')
const folder = join(root, 'tiles/0/0')
mkdirSync(folder, { recursive: true })
writeFileSync(join(folder, '0.mvt'), version === 'B' ? buildEmptyTile() : buildFixtureTile())
const file = join(root, 'search.sqlite')
writeSearchDatabase(file, { regionCode: region, packageVersion: version, indexVersion: version,
  places: [{ id: 'p1', name: 'Park ' + version, category: 'tourism', lon: 1, lat: 1,
    layer: 'poi', source_class: 'park', address: '', aliases: [], rank: 0 }] })
writeFileSync(join(root, 'manifest.json'), JSON.stringify({
  format: 'pseudos-vector', region_code: region, region_name: region, package_version: version,
  bbox, min_zoom: 0, max_zoom: 0, style_profile: 'default-light',
  search_format: 'sqlite-fts5', search_index_version: version, search_entries: 1,
  search_bytes: statSync(file).size, attribution: 'Synthetic demo data · nanbei-luduo',
}))
