/**
 * 矢量瓦片请求调度器。
 *
 * 责任边界：去重、并发限制、视口变化取消、缓存；不负责解码 MVT 或绘制。
 */

import { visibleTiles, tileKey, type TileId } from './tile.ts'
import type { ViewState, Viewport } from './camera.ts'
import { MAX_ZOOM } from './mercator.ts'

export type TileLoader = (
  tile: TileId,
  signal: AbortSignal,
) => Promise<ArrayBuffer>

interface SchedulerOptions {
  baseUrl: string
  style: string
  maxConcurrent?: number
  maxAttempts?: number
  baseRetryDelayMs?: number
  maxCacheEntries?: number
}

interface InFlight {
  queued: Queued
  promise: Promise<ArrayBuffer>
}

interface Queued {
  tile: TileId
  key: string
  loader: TileLoader
  controller: AbortController
  resolve: (data: ArrayBuffer) => void
  reject: (error: unknown) => void
  active: boolean
  retryTimer: ReturnType<typeof setTimeout> | null
  settled: boolean
  attempt: number
}

const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_BASE_RETRY_DELAY_MS = 100
const DEFAULT_MAX_CACHE_ENTRIES = 256
const MAX_RETRY_DELAY_MS = 30_000

/** 瓦片请求错误；retryable=false 时调度器不再重试。 */
export class TileRequestError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean) {
    super(message)
    this.name = 'TileRequestError'
    this.retryable = retryable
  }
}

/**
 * 区域包版本冲突（HTTP 409）。
 *
 * 请求 URL 携带的包版本已过期时后端返回 409；此时重试同一 URL 没有
 * 意义，调用方应刷新包目录并以新版本重建 ``VectorMap``。
 */
export class TileVersionConflictError extends Error {
  readonly status = 409

  constructor(message = '矢量瓦片地图包版本已更新') {
    super(message)
    this.name = 'TileVersionConflictError'
  }
}

/** 仅 408、429 与 5xx 视为可恢复的瓦片 HTTP 状态。 */
export function isRetryableTileStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/** 409 表示请求里的包版本已过期，需要刷新目录而不是重试。 */
export function isVersionConflictTileStatus(status: number): boolean {
  return status === 409
}

export class TileScheduler {
  private readonly maxConcurrent: number
  private readonly maxAttempts: number
  private readonly baseRetryDelayMs: number
  private readonly maxCacheEntries: number
  private readonly cache = new Map<string, ArrayBuffer>()
  private readonly inFlight = new Map<string, InFlight>()
  private readonly queue: Queued[] = []
  private activeCount = 0
  private clearing = false

  constructor(options: SchedulerOptions) {
    if (!options.baseUrl.trim()) {
      throw new Error('baseUrl 不能为空')
    }
    if (!options.style.trim()) {
      throw new Error('style 不能为空')
    }
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES
    if (!Number.isInteger(this.maxConcurrent) || this.maxConcurrent < 1) {
      throw new Error('maxConcurrent 必须是正整数')
    }
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new Error('maxAttempts 必须是正整数')
    }
    if (!Number.isInteger(this.baseRetryDelayMs) || this.baseRetryDelayMs < 0) {
      throw new Error('baseRetryDelayMs 必须是非负整数')
    }
    if (!Number.isInteger(this.maxCacheEntries) || this.maxCacheEntries < 1) {
      throw new Error('maxCacheEntries 必须是正整数')
    }
  }

  /**
   * 更新可视瓦片集合并取消离开视口的在途任务。
   * 返回的瓦片由调用方决定是否请求，避免调度器偷偷发起网络请求。
   */
  update(
    view: ViewState,
    viewport: Viewport,
    maxTileZoom = MAX_ZOOM,
  ): TileId[] {
    if (
      !Number.isInteger(maxTileZoom)
      || maxTileZoom < 0
      || maxTileZoom > MAX_ZOOM
    ) {
      throw new Error(`maxTileZoom 必须位于 0..${MAX_ZOOM}`)
    }
    const activeZoom = Math.min(Math.floor(view.zoom), maxTileZoom)
    const tiles = visibleTiles(view, viewport, activeZoom)
    const visible = new Set(tiles.map(tileKey))
    this.cancelOutside(visible)
    return tiles
  }

  /**
   * 请求一个瓦片；相同 tile 的在途请求会合并，成功结果会写入缓存。
   */
  request(tile: TileId, loader: TileLoader, key = tileKey(tile)): Promise<ArrayBuffer> {
    const cached = this.cache.get(key)
    if (cached) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return Promise.resolve(cached)
    }
    const existing = this.inFlight.get(key)
    if (existing) {
      return existing.promise
    }

    const controller = new AbortController()
    let resolveRequest!: (data: ArrayBuffer) => void
    let rejectRequest!: (error: unknown) => void
    const promise = new Promise<ArrayBuffer>((resolve, reject) => {
      resolveRequest = resolve
      rejectRequest = reject
    })
    const queued: Queued = {
      tile,
      key,
      loader,
      controller,
      resolve: resolveRequest,
      reject: rejectRequest,
      active: false,
      retryTimer: null,
      settled: false,
      attempt: 0,
    }
    this.inFlight.set(key, { queued, promise })
    this.queue.push(queued)
    this.pump()
    return promise
  }

  cancelOutside(visible: ReadonlySet<string>): void {
    this.clearing = true
    try {
      for (const entry of [...this.inFlight.values()]) {
        if (!visible.has(entry.queued.key)) this.finish(entry.queued, abortError())
      }
    } finally {
      this.clearing = false
      this.pump()
    }
  }

  getActiveCount(): number {
    return this.activeCount
  }

  getCached(tile: TileId): ArrayBuffer | undefined {
    return this.cache.get(tileKey(tile))
  }

  clear(): void {
    this.clearing = true
    try {
      for (const entry of [...this.inFlight.values()]) {
        this.finish(entry.queued, abortError())
      }
    } finally {
      this.clearing = false
    }
    this.cache.clear()
  }

  private pump(): void {
    if (this.clearing) return
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const queued = this.queue.shift()
      if (!queued) return
      if (queued.controller.signal.aborted) {
        this.finish(queued, abortError())
        continue
      }
      queued.active = true
      this.activeCount += 1
      void this.runAttempt(queued)
    }
  }

  private async runAttempt(queued: Queued): Promise<void> {
    queued.attempt += 1
    try {
      const data = await queued.loader(queued.tile, queued.controller.signal)
      if (queued.settled) return
      this.cacheSet(queued.key, data)
      this.finish(queued)
    } catch (error) {
      if (queued.settled) return
      if (shouldRetry(error) && queued.attempt < this.maxAttempts) this.retryLater(queued)
      else this.finish(queued, error ?? new Error('瓦片加载失败'))
    }
  }

  /** 重试等待期间释放并发槽，避免弱网下其他可用瓦片也被阻塞。 */
  private retryLater(queued: Queued): void {
    queued.active = false
    this.activeCount -= 1
    const delay = Math.min(this.baseRetryDelayMs * 2 ** (queued.attempt - 1), MAX_RETRY_DELAY_MS)
    queued.retryTimer = setTimeout(() => {
      queued.retryTimer = null
      if (queued.settled) return
      this.queue.push(queued)
      this.pump()
    }, delay)
    this.pump()
  }

  private finish(queued: Queued, error?: unknown): void {
    if (queued.settled) return
    queued.settled = true
    if (queued.retryTimer !== null) {
      clearTimeout(queued.retryTimer)
      queued.retryTimer = null
    }
    this.inFlight.delete(queued.key)
    if (error !== undefined) queued.controller.abort()
    this.removeQueued(queued)
    if (queued.active) {
      queued.active = false
      this.activeCount -= 1
    }
    if (error === undefined) queued.resolve(this.cache.get(queued.key) as ArrayBuffer)
    else queued.reject(error)
    this.pump()
  }

  private removeQueued(queued: Queued): void {
    const index = this.queue.indexOf(queued)
    if (index >= 0) this.queue.splice(index, 1)
  }

  private cacheSet(key: string, data: ArrayBuffer): void {
    this.cache.set(key, data)
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) return
      this.cache.delete(oldest)
    }
  }
}

function abortError(): DOMException {
  return new DOMException('tile request aborted', 'AbortError')
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  if (error instanceof TileVersionConflictError) return false
  return !(error instanceof TileRequestError) || error.retryable
}
