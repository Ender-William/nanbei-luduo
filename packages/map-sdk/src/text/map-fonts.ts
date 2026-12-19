/** 每个地图实例拥有自己的字体。只在整组准备好后替换，销毁时移除注册。 */
interface Face {
  file?: string
  sha256?: string
  weight?: number
  style?: string
  unicode_range?: string
}

interface FontManifest {
  family?: string
  faces?: Face[]
}

const MAX_FACES = 16
const MAX_FONT_BYTES = 32 * 1024 ** 2

function faceUrl(base: string, face: Face): string {
  const file = String(face?.file ?? '')
  if (!/^[a-z0-9][a-z0-9.-]{0,127}\.woff2$/.test(file)) throw new Error('地图字体文件名无效')
  if (face.sha256 != null && !/^[a-f0-9]{64}$/.test(face.sha256)) throw new Error('字体 SHA-256 无效')
  const version = face.sha256 ? '?sha256=' + face.sha256 : ''
  return base.replace(/\/+$/, '') + '/' + file + version
}

async function verifyFont(bytes: ArrayBuffer, expected?: string): Promise<void> {
  if (!bytes.byteLength || bytes.byteLength > MAX_FONT_BYTES) throw new Error('地图字体大小异常')
  // 非安全上下文可能没有 Web Crypto，地址中的版本仍由本地读取端验证。
  if (!expected || !globalThis.crypto?.subtle) return
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const actual = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('')
  if (actual !== expected) throw new Error('地图字体 SHA-256 不匹配')
}

async function readManifest(response: Response): Promise<{ family: string; faces: Face[] }> {
  if (!response.ok) throw new Error('地图字体清单请求失败：' + response.status)
  const body = await response.json() as FontManifest & { data?: FontManifest }
  const { family, faces } = body.data ?? body
  if (!family?.trim() || /[\x00-\x1f"\\]/.test(family)
    || !Array.isArray(faces) || !faces.length || faces.length > MAX_FACES) {
    throw new Error('地图字体清单不完整')
  }
  const version = faces.map(face => face.sha256?.slice(0, 12)).filter(Boolean).join('-')
  return { family: family.trim() + (version ? ' ' + version : ''), faces }
}

async function loadFace(
  family: string, face: Face, url: string, fetchImpl: typeof fetch, headers: Headers, signal: AbortSignal,
): Promise<FontFace> {
  signal.throwIfAborted()
  const response = await fetchImpl(url, { headers, signal })
  if (!response.ok) throw new Error('地图字体请求失败：' + response.status)
  const bytes = await response.arrayBuffer()
  signal.throwIfAborted()
  await verifyFont(bytes, face.sha256)
  const options: FontFaceDescriptors = {
    weight: String(face.weight || 400), style: face.style || 'normal',
  }
  if (face.unicode_range) options.unicodeRange = face.unicode_range
  return new FontFace(family, bytes, options).load()
}

export class MapFonts {
  private faces: FontFace[] = []
  private current?: AbortController
  private destroyed = false
  stack?: string

  async load(
    manifestUrl: string, fontBaseUrl: string, token: string | null,
    fetchImpl: typeof fetch, defaultHeaders?: HeadersInit, parent?: AbortSignal,
  ): Promise<void> {
    if (this.destroyed) throw new DOMException('字体已释放', 'AbortError')
    this.current?.abort()
    this.current = new AbortController()
    const signal = parent ? AbortSignal.any([parent, this.current.signal]) : this.current.signal
    signal.throwIfAborted()
    const headers = new Headers(defaultHeaders)
    if (token && !headers.has('authorization')) headers.set('authorization', 'Bearer ' + token)
    const { family, faces } = await readManifest(await fetchImpl(manifestUrl, { headers, signal }))
    const ready: FontFace[] = []
    for (const face of faces) {
      ready.push(await loadFace(family, face, faceUrl(fontBaseUrl, face), fetchImpl, headers, signal))
    }
    signal.throwIfAborted()
    for (const font of ready) document.fonts.add(font)
    for (const font of this.faces) document.fonts.delete(font)
    this.faces = ready
    this.stack = '"' + family + '"'
    this.current = undefined
  }

  destroy(): void {
    this.destroyed = true
    this.current?.abort()
    for (const font of this.faces) document.fonts.delete(font)
    this.faces = []
    this.stack = undefined
  }
}
