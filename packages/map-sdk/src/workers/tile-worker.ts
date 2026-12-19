/// <reference lib="webworker" />

import { decodeVectorTile } from '../core/vector-tile.ts'

self.onmessage = (event: MessageEvent<{ id: number; buffer: ArrayBuffer }>) => {
  const { id, buffer } = event.data
  try {
    const layers = decodeVectorTile(new Uint8Array(buffer))
    self.postMessage({ id, layers })
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
