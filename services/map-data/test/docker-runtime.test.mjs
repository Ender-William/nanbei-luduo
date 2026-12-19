/** 用生产镜像入口的本地依赖图检查 COPY 范围。 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const dockerfile = readFileSync(new URL('Dockerfile', root), 'utf8')
const copySources = [...dockerfile.matchAll(/^COPY\s+(.+)\s+\.\/.*$/gm)]
  .flatMap(match => match[1].split(/\s+/))
const runtime = readdirSync(root).filter(name => name.endsWith('.mjs'))

test('image contains the complete runtime including transitive server dependencies', () => {
  for (const name of runtime) {
    assert.ok(copySources.includes(name) || copySources.includes('*.mjs'), name)
  }
  assert.ok(copySources.includes('catalog'))
  assert.ok(copySources.includes('assets'))
  assert.doesNotMatch(dockerfile, /^COPY\s+\.\s+/m)
})

test('production image has a health check that exercises readiness', () => {
  assert.match(dockerfile, /^HEALTHCHECK /m)
  assert.match(dockerfile, /\/readyz/)
  assert.match(dockerfile, /MAP_DATA_PORT/)
})
