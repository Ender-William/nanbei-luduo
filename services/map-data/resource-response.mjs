/** 为可更新资源提供内容摘要，只有指定了正确摘要的 URL 才可以长期缓存。 */
import { createHash } from 'node:crypto'
import { matchesEtag } from './http-policy.mjs'

const JSON_TYPE = 'application/json; charset=utf-8'

export function resource(data, type = JSON_TYPE) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(type === JSON_TYPE ? JSON.stringify(data) : data)
  return { body, type, sha256: createHash('sha256').update(body).digest('hex') }
}

export function sendResource(request, response, value, pinned = false) {
  const etag = '"' + value.sha256 + '"'
  response.setHeader('etag', etag)
  response.setHeader('cache-control', pinned ? 'public, max-age=31536000, immutable' : 'no-cache')
  if (matchesEtag(request.headers['if-none-match'], etag)) {
    response.writeHead(304)
    return response.end()
  }
  response.writeHead(200, { 'content-type': value.type, 'content-length': value.body.length })
  response.end(request.method === 'HEAD' ? undefined : value.body)
}
