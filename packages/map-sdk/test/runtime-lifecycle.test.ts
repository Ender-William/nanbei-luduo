/** Worker 故障和高速拖动下的取消不能留下悬挂 Promise 或重复启动任务。 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { TileDecoder } from '../src/core/tile-decoder.ts'
import { TileRequestError, TileScheduler } from '../src/core/tile-scheduler.ts'
import { LocalSearchClient } from '../src/search/client.ts'

class TestWorker {
  sent = 0
  terminated = 0
  onerror: (() => void) | null = null
  onmessageerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage() { this.sent += 1 }
  terminate() { this.terminated += 1 }
}

const tile = { z: 0, x: 0, y: 0 }
const defaults = { baseUrl: '/v1', style: 'light', maxConcurrent: 1 }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('local search resolves worker failure, close and duplicate close deterministically', async () => {
  const worker = new TestWorker()
  const client = new LocalSearchClient(worker as unknown as Worker)
  const loading = client.load([])
  const search = client.search({ query: 'Peak' })
  assert.equal(typeof worker.onerror, 'function')
  worker.onerror?.()
  await assert.rejects(loading, /Worker/)
  await assert.rejects(search, /Worker/)
  await assert.rejects(client.load([]), /Worker|关闭/)
  client.terminate()
  client.terminate()
  assert.equal(worker.terminated, 1)
  assert.equal(worker.sent, 2)
})

test('cancelling local queries discards late results without shutting down the index', async () => {
  const worker = new TestWorker()
  const client = new LocalSearchClient(worker as unknown as Worker)
  const controller = new AbortController()
  const search = client.search({}, { signal: controller.signal })
  controller.abort()
  worker.onmessage?.({ data: { type: 'results', requestId: 1, results: [] } } as MessageEvent)
  await assert.rejects(search, { name: 'AbortError' })
  const next = client.search({})
  worker.onmessage?.({ data: { type: 'results', requestId: 2, results: [] } } as MessageEvent)
  assert.deepEqual(await next, [])
  client.terminate()
})

test('a failed postMessage is a rejected request and does not leave pending work', async () => {
  const worker = new TestWorker()
  worker.postMessage = () => { throw new DOMException('clone', 'DataCloneError') }
  const client = new LocalSearchClient(worker as unknown as Worker)
  await assert.rejects(client.load([]), { name: 'DataCloneError' })
  client.terminate()
})

test('tile worker is lazy and cannot decode after destroy or stay alive after a message error', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Worker', original)
    else Reflect.deleteProperty(globalThis, 'Worker')
  })
  const workers: TestWorker[] = []
  class WorkerProbe extends TestWorker {
    constructor() { super(); workers.push(this) }
  }
  Object.defineProperty(globalThis, 'Worker', { value: WorkerProbe, configurable: true })
  const decoder = new TileDecoder()
  assert.equal(workers.length, 0)
  const attempt = decoder.decode(new ArrayBuffer(3))
  assert.equal(workers.length, 1)
  workers[0].onmessageerror?.()
  await assert.rejects(attempt, /Worker/)
  decoder.destroy()
  decoder.destroy()
  await assert.rejects(decoder.decode(new ArrayBuffer(1)), /停止|关闭/)
  assert.equal(workers[0].terminated, 1)
})

test('cancelOutside never starts a doomed queued task while processing cancellation', async () => {
  const scheduler = new TileScheduler(defaults)
  const started: string[] = []
  const requests = ['a', 'b', 'c', 'visible'].map(key => scheduler.request(tile, async () => {
    started.push(key)
    if (key === 'visible') return new ArrayBuffer(1)
    return new Promise<ArrayBuffer>(() => {})
  }, key))
  scheduler.cancelOutside(new Set(['visible']))
  const result = await Promise.allSettled(requests)
  assert.deepEqual(started, ['a', 'visible'])
  assert.deepEqual(result.map(row => row.status), ['rejected', 'rejected', 'rejected', 'fulfilled'])
  assert.equal(scheduler.getActiveCount(), 0)
})

test('synchronous loader failures release concurrency slots and AbortError never retries', async () => {
  const scheduler = new TileScheduler({ ...defaults, baseRetryDelayMs: 1 })
  await assert.rejects(scheduler.request(tile, () => { throw new TileRequestError('no', false) }), /no/)
  assert.equal(scheduler.getActiveCount(), 0)
  let attempts = 0
  await assert.rejects(scheduler.request(tile, async () => {
    attempts += 1
    throw new DOMException('aborted', 'AbortError')
  }), { name: 'AbortError' })
  assert.equal(attempts, 1)
})

test('retry delays allow other visible tiles to finish first', async () => {
  const scheduler = new TileScheduler({ ...defaults, baseRetryDelayMs: 60, maxAttempts: 2 })
  const order: string[] = []
  const slow = scheduler.request(tile, async () => {
    order.push('a')
    if (order.length === 1) throw new Error('temporary')
    return new ArrayBuffer(1)
  }, 'a')
  const quick = scheduler.request(tile, async () => {
    order.push('b')
    return new ArrayBuffer(1)
  }, 'b')
  await tick()
  await Promise.all([slow, quick])
  assert.deepEqual(order, ['a', 'b', 'a'])
})
