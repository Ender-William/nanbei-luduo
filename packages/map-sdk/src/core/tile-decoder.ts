import {
  decodeVectorTile,
  type VectorTileLayer,
} from './vector-tile.ts'

interface Pending {
  resolve: (layers: VectorTileLayer[]) => void
  reject: (error: Error) => void
}

/** 把 MVT 解码放到 Worker，主线程只接收已归一化图层。 */
export class TileDecoder {
  private worker: Worker | null = null
  private nextId = 1
  private readonly pending = new Map<number, Pending>()

  private initialized = false
  private destroyed = false

  private start(): void {
    this.initialized = true
    try {
      this.worker = new Worker(
        new URL('../workers/tile-worker.ts', import.meta.url),
        { type: 'module' },
      )
      this.worker.onmessage = (event: MessageEvent<{
        id: number
        layers?: VectorTileLayer[]
        error?: string
      }>) => {
        const { id, layers, error } = event.data
        const request = this.pending.get(id)
        if (!request) return
        this.pending.delete(id)
        if (layers) request.resolve(layers)
        else request.reject(new Error(error || '矢量瓦片解码失败'))
      }
      this.worker.onerror = this.worker.onmessageerror = () => {
        this.failAll(new Error('矢量瓦片解码 Worker 不可用'))
      }
    } catch {
      this.worker = null
    }
  }

  decode(buffer: ArrayBuffer): Promise<VectorTileLayer[]> {
    if (this.destroyed) return Promise.reject(new Error('矢量瓦片解码已停止'))
    if (!this.initialized) this.start()
    if (!this.worker) {
      try {
        return Promise.resolve(decodeVectorTile(buffer))
      } catch (error) {
        return Promise.reject(error)
      }
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<VectorTileLayer[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      // The scheduler retains this buffer for subsequent visits to the same tile.
      try {
        this.worker?.postMessage({ id, buffer })
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.failAll(new Error('矢量瓦片解码已停止'))
  }

  private failAll(error: Error): void {
    if (this.worker) {
      this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null
      this.worker.terminate()
    }
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
    this.worker = null
  }
}
