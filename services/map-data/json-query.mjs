import { MapDataStoreError } from './package-catalog.mjs'

const MAX_QUERY_BYTES = 16 * 1024

/** Read a small JSON query and normalize filters to the same representation as GET. */
export async function readQuery(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new MapDataStoreError(415, 'MAP_DATA_415', '请使用 application/json')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_QUERY_BYTES) {
      request.resume()
      throw new MapDataStoreError(413, 'MAP_DATA_413', '查询正文过大')
    }
    chunks.push(chunk)
  }
  let input
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '无效 JSON')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new MapDataStoreError(400, 'MAP_DATA_400', '查询必须是对象')
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(input)) {
    if (value == null) continue
    if (!validValue(key, value)) {
      throw new MapDataStoreError(400, 'MAP_DATA_400', '查询字段格式不正确')
    }
    params.set(key, String(value))
  }
  return params
}

function validValue(key, value) {
  if (key === 'bbox' && Array.isArray(value)) {
    return value.length === 4 && value.every(Number.isFinite)
  }
  if (typeof value === 'string') return true
  return !['q', 'bbox', 'category', 'sort'].includes(key) && Number.isFinite(value)
}
