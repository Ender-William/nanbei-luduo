/** 管理镜像通过 /opt/map-builder/mapdata 目录链接调用 CLI。入口必须真实执行。 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('derive CLI executes through a directory symlink and reports invalid invocations', t => {
  const root = mkdtempSync(join(tmpdir(), 'luduo-cli-'))
  const link = join(root, 'mapdata')
  t.after(() => rmdirSync(root))
  symlinkSync(fileURLToPath(new URL('../', import.meta.url)), link, 'junction')
  try {
    const tool = join(link, 'tools', 'derive-package.mjs')
    const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' })
    const help = run('--help')
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /derive-package\.mjs/)
    assert.notEqual(run('--not-a-flag').status, 0)
  } finally {
    unlinkSync(link)
  }
})
