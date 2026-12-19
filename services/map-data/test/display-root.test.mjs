import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMapDataServer } from '../server.mjs'

const catalog = 'catalog/organic-maps-regions.json'
const font = 'assets/organic-roboto-medium.woff2'
const digest = data => createHash('sha256').update(data).digest('hex')

function sample(t) {
  const root = mkdtempSync(join(tmpdir(), 'luduo-display-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['assets', 'catalog']) {
    cpSync(new URL('../' + dir, import.meta.url), join(root, dir), { recursive: true })
  }
  const info = JSON.parse(readFileSync(join(root, catalog)))
  info.revision = 987654
  writeFileSync(join(root, catalog), JSON.stringify(info))
  // 用另一份已知的 WOFF2 观察各服务实例的摘要是否相互独立。
  const bytes = readFileSync(join(root, 'assets/noto-sans-latin-600.woff2'))
  writeFileSync(join(root, font), bytes)
  const files = [catalog, ...readdirSync(join(root, 'assets')).map(name => 'assets/' + name)]
  const record = {
    revision: info.revision, source_index_sha256: '0'.repeat(64),
    source_files: { 'catalog/countries.json': '1'.repeat(64) },
    output_files: Object.fromEntries(files.map(file => [file, digest(readFileSync(join(root, file)))])),
  }
  const save = () => writeFileSync(join(root, 'display-sources.json'), JSON.stringify(record))
  save()
  return { root, record, save, bytes }
}

async function request(t, displayRoot) {
  const server = createMapDataServer({ displayRoot })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return async route => fetch('http://127.0.0.1:' + server.address().port + '/v1/' + route)
}

test('external display snapshots are isolated and read only data from known files', async t => {
  const { root, bytes } = sample(t)
  writeFileSync(join(root, 'fonts.mjs'), 'throw Error("untrusted module")')
  const local = await request(t)
  const custom = await request(t, root)
  writeFileSync(join(root, font), 'damaged after startup')
  const expected = digest(bytes)
  assert.equal((await (await custom('catalog/regions')).json()).revision, 987654)
  const url = 'fonts/organic-roboto-medium.woff2?sha256=' + expected
  assert.equal((await (await custom('fonts/manifest.json')).json()).faces[0].sha256, expected)
  assert.deepEqual(Buffer.from(await (await custom(url)).arrayBuffer()), bytes)
  assert.equal((await local(url)).status, 409)
  assert.notEqual((await (await local('catalog/regions')).json()).revision, 987654)
})

test('a damaged, incomplete or unrelated display snapshot fails before binding any port', t => {
  const { root, record, save } = sample(t)
  const create = () => createMapDataServer({ displayRoot: root })
  const old = record.output_files[font]
  delete record.output_files[font]
  save()
  assert.throws(create, /清单/)
  record.output_files[font] = old
  record.output_files['../outside'] = old
  save()
  assert.throws(create, /清单/)
  delete record.output_files['../outside']
  record.revision++
  save()
  assert.throws(create, /版本/)
  record.revision--
  save()
  writeFileSync(join(root, font), 'wOF2bad')
  assert.throws(create, /摘要/)
  record.output_files[font] = digest('wOF2bad')
  save()
  assert.throws(create, /WOFF2/)
  rmSync(join(root, 'display-sources.json'))
  assert.throws(create)
})

test('a display directory cannot redirect reads into another directory', t => {
  const { root } = sample(t)
  const other = sample(t).root
  rmSync(join(root, 'assets'), { recursive: true })
  symlinkSync(join(other, 'assets'), join(root, 'assets'), 'junction')
  assert.throws(() => createMapDataServer({ displayRoot: root }), /链接/)
})
