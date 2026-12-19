import assert from 'node:assert/strict'
import test from 'node:test'

import { optionalInteger } from '../demo/query-options.ts'

test('optional integer query values reject missing and decimal input', () => {
  assert.equal(optionalInteger(null), undefined)
  assert.equal(optionalInteger(''), undefined)
  assert.equal(optionalInteger('15.2'), undefined)
  assert.equal(optionalInteger('14'), 14)
})
