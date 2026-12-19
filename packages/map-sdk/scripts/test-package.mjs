/** Exercise the release tarball in an unrelated consumer directory. Run via npm. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'nanbei-npm-'))
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
try {
  const [pack] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', dir], process.cwd()))
  const paths = pack.files.map(file => file.path)
  for (const path of ['dist/index.js', 'dist/types/index.d.ts', 'LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.txt']) {
    assert.ok(paths.includes(path), path)
  }
  assert.ok(paths.some(path => /^dist\/assets\/tile-worker-.+\.js$/.test(path)))
  assert.ok(paths.some(path => /^dist\/assets\/search-worker-.+\.js$/.test(path)))
  assert.ok(paths.every(path => path.startsWith('dist/') || !path.includes('/')))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  npm(['install', '--offline', '--cache', join(dir, 'empty-cache'), '--ignore-scripts',
    '--no-audit', '--no-fund', './' + pack.filename], dir)
  const code = "import {VectorMap, MapDataClient} from 'nanbei-luduo-map-sdk'; " +
    "if (typeof VectorMap !== 'function' || !new MapDataClient('/v1').search) throw Error('exports')"
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: dir })
  await writeFile(join(dir, 'usage.mts'), `import {VectorMap,MapDataClient} from 'nanbei-luduo-map-sdk'
const client = new MapDataClient('/v1')
new VectorMap({canvas: document.createElement('canvas'), ...client.mapOptions()})
await client.feature({lon: 0, lat: 0, z: 12})
// @ts-expect-error browsing always follows the viewport
new VectorMap({canvas: document.createElement('canvas'), region: 'WEST'})
`)
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--noEmit',
    '--module', 'NodeNext', '--target', 'ES2022', '--strict', 'usage.mts'], { cwd: dir, stdio: 'inherit' })
  console.log('Packed SDK installed, imported and type-checked in an isolated consumer.')
} finally {
  await rm(dir, { recursive: true, force: true })
}
