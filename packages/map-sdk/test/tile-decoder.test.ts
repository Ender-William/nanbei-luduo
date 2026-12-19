import assert from 'node:assert/strict'
import test from 'node:test'

import { TileDecoder } from '../src/core/tile-decoder.ts'

test('tile worker leaves the cached tile available for a second decode', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  class TransferWorker {
    onmessage?: (event: { data: { id: number; layers: never[] } }) => void

    postMessage(message: { id: number; buffer: ArrayBuffer }, transfer?: Transferable[]) {
      const received = structuredClone(message, { transfer })
      assert.deepEqual([...new Uint8Array(received.buffer)], [1, 2, 3])
      this.onmessage?.({ data: { id: received.id, layers: [] } })
    }

    terminate() {}
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TransferWorker })
  const decoder = new TileDecoder()
  try {
    const cached = Uint8Array.of(1, 2, 3).buffer
    await decoder.decode(cached)
    assert.equal(cached.byteLength, 3)
    await decoder.decode(cached)
  } finally {
    decoder.destroy()
    if (original) Object.defineProperty(globalThis, 'Worker', original)
    else Reflect.deleteProperty(globalThis, 'Worker')
  }
})
