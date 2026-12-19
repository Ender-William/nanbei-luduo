import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const compose = readFileSync(
  new URL('../../docker-compose.yml', import.meta.url),
  'utf8',
)
const dockerfile = readFileSync(
  new URL('../Dockerfile', import.meta.url),
  'utf8',
)

const lines = compose.split(/\r?\n/)

function serviceBlock(name) {
  const start = lines.indexOf(`  ${name}:`)
  assert.ok(start >= 0, `missing ${name} service`)
  const block = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [a-zA-Z0-9_-]+:$/.test(lines[index])) break
    block.push(lines[index])
  }
  return block.join('\n')
}

test('map-data stays on an internal-only Docker network', () => {
  const block = serviceBlock('map-data')
  assert.match(block, /networks:\s*\n\s+- map_internal/)
  assert.doesNotMatch(block, /\bnetwork_mode:\s*host/)
  assert.doesNotMatch(block, /^\s+ports:/m)
  const networkStart = lines.indexOf('  map_internal:')
  assert.ok(networkStart >= 0, 'missing map_internal network')
  assert.equal(lines[networkStart + 1].trim(), 'internal: true')
})

test('map-data mounts packages read-only and drops privileges', () => {
  const block = serviceBlock('map-data')
  assert.match(block, /- mapdata:\/data:ro/)
  assert.match(block, /read_only: true/)
  assert.match(block, /no-new-privileges:true/)
  assert.match(block, /cap_drop:\s*\n\s+- ALL/)
  assert.match(block, /mem_limit: 256m/)
  assert.match(block, /cpus: "0.50"/)
})

test('map-data image runs as the unprivileged node user', () => {
  assert.match(dockerfile, /^USER node$/m)
  assert.doesNotMatch(dockerfile, /^USER root$/m)
})
