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
  resolve: (value: WorkerResponse) => void
  reject: (error: unknown) => void
  cleanup: () => void
}

export class LocalSearchClient {
  private readonly worker: Worker
  private readonly pending = new Map<number, Pending>()
  private nextRequestId = 1
  private closed?: Error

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
      pending.cleanup()
      if (message.type === 'error') pending.reject(new Error(message.message ?? '本地搜索失败'))
      else pending.resolve(message)
    }
    this.worker.onerror = this.worker.onmessageerror = () => {
      this.close(new Error('本地搜索 Worker 不可用'))
    }
  }

  async load(places: SearchPlace[]): Promise<number> {
    return (await this.request({ type: 'load', places })).count ?? 0
  }

  /** 取消只丢弃当前请求的结果，保留已加载的索引供后续查询复用。 */
  async search(request: SearchRequest, options?: { signal?: AbortSignal }): Promise<SearchResult[]> {
    return (await this.request({ type: 'search', request }, options?.signal)).results ?? []
  }

  terminate(): void {
    this.close(new Error('本地搜索已关闭'))
  }

  private request(payload: object, signal?: AbortSignal): Promise<WorkerResponse> {
    if (this.closed) return Promise.reject(this.closed)
    if (signal?.aborted) return Promise.reject(signal.reason)
    const requestId = this.nextRequestId++
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.pending.delete(requestId)
        reject(signal?.reason)
      }
      const cleanup = () => signal?.removeEventListener('abort', abort)
      signal?.addEventListener('abort', abort, { once: true })
      this.pending.set(requestId, { resolve, reject, cleanup })
      try {
        this.worker.postMessage({ ...payload, requestId })
      } catch (error) {
        this.pending.delete(requestId)
        cleanup()
        reject(error)
      }
    })
  }

  private close(reason: Error): void {
    if (this.closed) return
    this.closed = reason
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null
    this.worker.terminate()
    for (const pending of this.pending.values()) {
      pending.cleanup()
      pending.reject(reason)
    }
    this.pending.clear()
  }
}
