import { spawnSync } from 'node:child_process'

const python = process.platform === 'win32' ? 'python' : 'python3'
const result = spawnSync(python, [
  '-m',
  'unittest',
  'discover',
  '-s',
  'test',
  '-p',
  'test_*.py',
], { stdio: 'inherit' })
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
