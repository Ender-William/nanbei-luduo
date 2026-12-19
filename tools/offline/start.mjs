/** 已部署版本的入口。固定使用相邻 mapdata 目录，不读取远端或管理员配置。 */
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createMapDataServer } from './services/map-data/server.mjs'
import { startDemo } from './apps/demo/server.mjs'

const dataRoot = fileURLToPath(new URL('./mapdata/', import.meta.url))
const onlyAPI = process.argv.includes('--api-only')
const host = onlyAPI ? process.env.MAP_DATA_HOST ?? '127.0.0.1' : '127.0.0.1'
const port = onlyAPI ? Number(process.env.MAP_DATA_PORT ?? 8081) : 0
const reader = createMapDataServer({ dataRoot, onError: event => console.error(JSON.stringify(event)) })
reader.listen(port, host)
await once(reader, 'listening')
console.log('map-data ' + host + ':' + reader.address().port)
const demo = onlyAPI ? undefined : await startDemo('http://127.0.0.1:' + reader.address().port, '')

function close() {
  demo?.close()
  reader.close()
}
process.once('SIGTERM', close)
process.once('SIGINT', close)
