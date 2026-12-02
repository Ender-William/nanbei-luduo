/// <reference lib="webworker" />

import {
  MapSearchIndex,
  type SearchPlace,
  type SearchRequest,
} from '../core/search-index.ts'

const scope = self as unknown as DedicatedWorkerGlobalScope
let index: MapSearchIndex | null = null

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.type === 'load') {
    index = new MapSearchIndex(message.places)
    scope.postMessage({
      type: 'loaded',
      requestId: message.requestId,
      count: message.places.length,
    })
    return
  }
  if (message.type !== 'search') return
  if (!index) {
    scope.postMessage({
      type: 'error',
      requestId: message.requestId,
      message: '搜索索引尚未加载',
    })
    return
  }
  const started = performance.now()
  const results = index.search(message.request)
  scope.postMessage({
    type: 'results',
    requestId: message.requestId,
    results,
    elapsedMs: performance.now() - started,
  })
}

type WorkerRequest =
  | { type: 'load'; requestId: number; places: SearchPlace[] }
  | { type: 'search'; requestId: number; request: SearchRequest }
