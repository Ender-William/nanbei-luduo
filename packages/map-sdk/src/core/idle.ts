/** 由地图调度器在加载或绘制结束时唤醒。没有常驻定时器或空转的动画帧。 */
export interface IdleOptions {
  signal?: AbortSignal
  /** 默认 30 秒，传 0 可关闭超时。 */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647

export class IdleWaiters<T> {
  private readonly listeners = new Set<(result?: T) => void>()
  private destroyed = false

  wait(options: IdleOptions = {}): Promise<T> {
    const { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      if (this.destroyed) return reject(new DOMException('地图已销毁', 'AbortError'))
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
        return reject(new RangeError('无效的等待超时'))
      }
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        this.listeners.delete(finish)
      }
      const cancel = () => {
        cleanup()
        reject(signal?.reason ?? new DOMException('地图已销毁', 'AbortError'))
      }
      const finish = (result?: T) => {
        if (result === undefined) return cancel()
        cleanup()
        resolve(result)
      }
      const timer = timeoutMs ? setTimeout(() => {
        cleanup()
        reject(new DOMException('等待地图完成超时', 'TimeoutError'))
      }, timeoutMs) : undefined
      this.listeners.add(finish)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  resolve(result: T): void {
    for (const finish of this.listeners) finish(result)
  }

  destroy(): void {
    this.destroyed = true
    for (const finish of this.listeners) finish()
  }
}
