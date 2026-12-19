import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { MapFonts } from '../src/text/map-fonts.ts'

const raw = new Uint8Array([119, 79, 70, 50])
const sha256 = createHash('sha256').update(raw).digest('hex')
const origin = 'https://map.test/font'
const face = { file: 'latin.woff2', sha256 }
const added = new Set<FontFace>()
let loads = 0

test.before(() => {
  Object.assign(globalThis, {
    document: { fonts: added },
    FontFace: class {
      async load() { loads++; return this }
    },
  })
})

function source(files = [face], bytes = raw, requests: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = String(input)
    requests.push(url)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer local-test')
    if (url === origin) return Response.json({ family: 'Demo', faces: files })
    return new Response(Uint8Array.from(bytes))
  }
}

test('versioned font URL, loading isolated between maps, releases only owned font faces', async () => {
  const first = new MapFonts(), second = new MapFonts()
  const urls: string[] = []
  await first.load(origin, origin, 'local-test', source([face], raw, urls))
  assert.equal(urls[1], origin + '/latin.woff2?sha256=' + sha256)
  assert.match(first.stack!, /Demo/)
  await second.load(origin, origin, 'local-test', source())
  assert.equal(added.size, 2)
  first.destroy()
  first.destroy()
  assert.equal(added.size, 1)
  second.destroy()
  assert.equal(added.size, 0)
})

test('invalid hashes and interrupted font stacks do not leak a partially registered face', async () => {
  const fonts = new MapFonts()
  await assert.rejects(fonts.load(origin, origin, 'local-test', source([face], new Uint8Array([1]))), /SHA-256/)
  await assert.rejects(fonts.load(origin, origin, 'local-test', source([face, { ...face, file: '../bad' }])))
  assert.equal(added.size, 0)
  const controller = new AbortController()
  controller.abort()
  const count = loads
  await assert.rejects(fonts.load(origin, origin, 'local-test', source(), {}, controller.signal), { name: 'AbortError' })
  assert.equal(loads, count)
  assert.equal(added.size, 0)
  fonts.destroy()
})

test('destroyed map cannot publish fonts after its fetch eventually resolves', async () => {
  const fonts = new MapFonts()
  const pending = fonts.load(origin, origin, 'local-test', source())
  fonts.destroy()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(added.size, 0)
})
