import assert from 'node:assert/strict'
import test from 'node:test'

import { interactionPrepareCooldownMs } from '../src/webgl2/render-policy.ts'

test('interaction throttles expensive tile preparation', () => {
  assert.equal(interactionPrepareCooldownMs(true), 300)
})

test('idle rendering resumes tile preparation immediately', () => {
  assert.equal(interactionPrepareCooldownMs(false), 0)
})
