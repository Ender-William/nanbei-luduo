import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isRetryableTileStatus,
  isVersionConflictTileStatus,
  TileRequestError,
  TileVersionConflictError,
} from '../src/core/tile-scheduler.ts'

test('409 is classified as a version conflict, not a retryable failure', () => {
  assert.equal(isVersionConflictTileStatus(409), true)
  assert.equal(isRetryableTileStatus(409), false)
  for (const status of [408, 429, 500, 503]) {
    assert.equal(isVersionConflictTileStatus(status), false, `${status}`)
    assert.equal(isRetryableTileStatus(status), true, `${status}`)
  }
})

test('version conflict error carries status and is not a TileRequestError', () => {
  const error = new TileVersionConflictError()
  assert.equal(error.status, 409)
  assert.equal(error.name, 'TileVersionConflictError')
  assert.equal(error instanceof TileRequestError, false)
})
