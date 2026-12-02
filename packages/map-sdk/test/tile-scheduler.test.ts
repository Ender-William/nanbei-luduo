import assert from 'node:assert/strict'
import test from 'node:test'

import {
  TileRequestError,
  TileScheduler,
  isRetryableTileStatus,
} from '../src/core/tile-scheduler.ts'

const VIEW = {
  center: [0, 0] as const,
  zoom: 0,
  bearing: 0,
  pitch: 0,
}

test('scheduler caches and coalesces the same tile request', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 2,
  })
  let calls = 0
  const payload = new ArrayBuffer(4)
  const loader = async () => {
    calls += 1
    await Promise.resolve()
    return payload
  }
  const tile = { z: 0, x: 0, y: 0 }

  const first = scheduler.request(tile, loader)
  const second = scheduler.request(tile, loader)
  const [a, b] = await Promise.all([first, second])

  assert.equal(calls, 1)
  assert.equal(a, payload)
  assert.equal(b, payload)
  assert.equal(await scheduler.request(tile, loader), payload)
  assert.equal(calls, 1)
})

test('scheduler honors the concurrent request limit', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
  })
  const gates: Array<() => void> = []
  const loader = async (_tile: { z: number; x: number; y: number }) =>
    await new Promise<ArrayBuffer>((resolve) => {
      gates.push(() => resolve(new ArrayBuffer(1)))
    })

  const first = scheduler.request({ z: 0, x: 0, y: 0 }, loader)
  const second = scheduler.request({ z: 1, x: 1, y: 1 }, loader)
  await Promise.resolve()
  assert.equal(scheduler.getActiveCount(), 1)
  assert.equal(gates.length, 1)

  gates[0]()
  await first
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(gates.length, 2)
  gates[1]()
  await second
})

test('leaving the viewport aborts in-flight tiles and keeps cached tiles', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 2,
  })
  const cached = new ArrayBuffer(1)
  await scheduler.request(
    { z: 0, x: 0, y: 0 },
    async () => cached,
  )

  let signal: AbortSignal | undefined
  const pending = scheduler.request(
    { z: 1, x: 1, y: 1 },
    async (_tile, requestSignal) => {
      signal = requestSignal
      return new Promise<ArrayBuffer>((_resolve, reject) => {
        requestSignal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    },
  )

  scheduler.update(VIEW, { width: 1, height: 1 })
  assert.equal(signal?.aborted, true)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(await scheduler.request(
    { z: 0, x: 0, y: 0 },
    async () => new ArrayBuffer(9),
  ), cached)
})

test('visible tile calculation is exposed by update', () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
  })

  assert.deepEqual(
    scheduler.update(VIEW, { width: 1, height: 1 }),
    [{ z: 0, x: 0, y: 0 }],
  )
})

test('scheduler clamps overzoom activity to the source maximum', () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
  })
  const tiles = scheduler.update(
    { ...VIEW, zoom: 15.4 },
    { width: 1280, height: 800 },
    14,
  )

  assert.ok(tiles.length > 0)
  assert.ok(tiles.every((tile) => tile.z === 14))
})

test('scheduler retries transient failures with a bounded policy', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
    maxAttempts: 3,
    baseRetryDelayMs: 1,
  })
  let calls = 0
  const data = await scheduler.request(
    { z: 0, x: 0, y: 0 },
    async () => {
      calls += 1
      if (calls < 3) throw new Error('temporary')
      return new ArrayBuffer(2)
    },
  )

  assert.equal(calls, 3)
  assert.equal(data.byteLength, 2)
})

test('scheduler stops retrying when a queued tile leaves the viewport', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
    maxAttempts: 3,
    baseRetryDelayMs: 20,
  })
  let calls = 0
  const pending = scheduler.request(
    { z: 1, x: 1, y: 1 },
    async (_tile, signal) => {
      calls += 1
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
      return new ArrayBuffer(1)
    },
  )
  await Promise.resolve()
  scheduler.update(VIEW, { width: 1, height: 1 })

  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('scheduler rejects immediately when a backoff tile leaves the viewport', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
    maxAttempts: 3,
    baseRetryDelayMs: 1_000,
  })
  let calls = 0
  const pending = scheduler.request(
    { z: 1, x: 1, y: 1 },
    async () => {
      calls += 1
      throw new Error('temporary offline')
    },
  )
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls, 1)

  const started = Date.now()
  scheduler.update(VIEW, { width: 1, height: 1 })
  await assert.rejects(pending, { name: 'AbortError' })

  assert.ok(Date.now() - started < 200)
  assert.equal(calls, 1)
  assert.equal(scheduler.getActiveCount(), 0)
})

test('late tile success after cancellation is not cached', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
  })
  let release!: (data: ArrayBuffer) => void
  const pending = scheduler.request(
    { z: 1, x: 1, y: 1 },
    async () => await new Promise<ArrayBuffer>((resolve) => {
      release = resolve
    }),
  )
  await Promise.resolve()
  scheduler.update(VIEW, { width: 1, height: 1 })
  await assert.rejects(pending, { name: 'AbortError' })

  release(new ArrayBuffer(8))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(scheduler.getCached({ z: 1, x: 1, y: 1 }), undefined)
  assert.equal(scheduler.getActiveCount(), 0)
})

test('clear cancels queued and active tiles without starting more loaders', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
  })
  let calls = 0
  const loader = async (_tile: { z: number; x: number; y: number }) => {
    calls += 1
    return await new Promise<ArrayBuffer>(() => {
      // 故意不响应 abort，验证调度器自身会立即结算。
    })
  }
  const first = scheduler.request({ z: 0, x: 0, y: 0 }, loader)
  const second = scheduler.request({ z: 1, x: 1, y: 1 }, loader)
  await Promise.resolve()
  assert.equal(calls, 1)

  scheduler.clear()

  await assert.rejects(first, { name: 'AbortError' })
  await assert.rejects(second, { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.equal(scheduler.getActiveCount(), 0)
})

test('scheduler does not retry a permanent tile request error', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
    maxAttempts: 3,
    baseRetryDelayMs: 1,
  })
  let calls = 0
  await assert.rejects(
    scheduler.request(
      { z: 0, x: 0, y: 0 },
      async () => {
        calls += 1
        throw new TileRequestError('unauthorized', false)
      },
    ),
    /unauthorized/,
  )

  assert.equal(calls, 1)
})

test('scheduler retries a retryable tile request error up to the limit', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxConcurrent: 1,
    maxAttempts: 3,
    baseRetryDelayMs: 1,
  })
  let calls = 0
  await assert.rejects(
    scheduler.request(
      { z: 0, x: 0, y: 0 },
      async () => {
        calls += 1
        throw new TileRequestError('server unavailable', true)
      },
    ),
    /server unavailable/,
  )

  assert.equal(calls, 3)
})

test('tile HTTP status retry policy retries only transient failures', () => {
  assert.equal(isRetryableTileStatus(401), false)
  assert.equal(isRetryableTileStatus(403), false)
  assert.equal(isRetryableTileStatus(404), false)
  assert.equal(isRetryableTileStatus(408), true)
  assert.equal(isRetryableTileStatus(429), true)
  assert.equal(isRetryableTileStatus(503), true)
})

test('cache evicts the oldest tile when its size limit is reached', async () => {
  const scheduler = new TileScheduler({
    baseUrl: '/api/v1/map/tiles',
    style: 'default-light',
    maxCacheEntries: 1,
  })
  await scheduler.request(
    { z: 0, x: 0, y: 0 },
    async () => new ArrayBuffer(1),
  )
  await scheduler.request(
    { z: 1, x: 1, y: 1 },
    async () => new ArrayBuffer(1),
  )

  assert.equal(scheduler.getCached({ z: 0, x: 0, y: 0 }), undefined)
  assert.ok(scheduler.getCached({ z: 1, x: 1, y: 1 }))
})
