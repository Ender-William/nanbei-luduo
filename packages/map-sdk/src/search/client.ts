/**
 * 浏览器端本地搜索客户端。
 *
 * 索引在 Web Worker 内常驻，主线程只负责收发结果，避免 4K 绘制期间
 * 被 20k+ 地名检索阻塞。
 */

import type {
  SearchPlace,
  SearchRequest,
  SearchResult,
} from '../core/search-index.ts'

interface WorkerResponse {
  type: 'loaded' | 'results' | 'error'
  requestId: number
  count?: number
  results?: SearchResult[]
  elapsedMs?: number
  message?: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

export class LocalSearchClient {
  private readonly worker: Worker
  private readonly pending = new Map<number, Pending>()
  private nextRequestId = 1

  constructor(worker?: Worker) {
    this.worker = worker ?? new Worker(
      new URL('./search-worker.ts', import.meta.url),
      { type: 'module' },
    )
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const message = event.data
      const pending = this.pending.get(message.requestId)
      if (!pending) return
      this.pending.delete(message.requestId)
      if (message.type === 'error') {
        pending.reject(new Error(message.message ?? '本地搜索失败'))
      } else {
        pending.resolve(message)
      }
    }
  }

  load(places: SearchPlace[]): Promise<number> {
    const requestId = this.nextRequestId++
    const response = new Promise<WorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
    })
    this.worker.postMessage({ type: 'load', requestId, places })
    return response.then((message) => message.count ?? 0)
  }

  search(request: SearchRequest): Promise<SearchResult[]> {
    const requestId = this.nextRequestId++
    const response = new Promise<WorkerResponse>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
    })
    this.worker.postMessage({ type: 'search', requestId, request })
    return response.then((message) => message.results ?? [])
  }

  terminate(): void {
    this.worker.terminate()
    for (const pending of this.pending.values()) {
      pending.reject(new Error('本地搜索已关闭'))
    }
    this.pending.clear()
  }
}
