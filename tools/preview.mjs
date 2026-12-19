/** 启动只读的本机预览。优先使用显式服务地址，其次为本地目录或内置样例。 */
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startDemo } from '../apps/demo/server.mjs'
import { createMapDataServer } from '../services/map-data/server.mjs'

const fixture = process.argv.includes('--fixture')
const localData = fileURLToPath(new URL('../.runtime/mapdata', import.meta.url))

function dataRoot() {
  if (fixture) return undefined
  if (process.env.MAP_DATA_ROOT?.trim()) return resolve(process.env.MAP_DATA_ROOT)
  return existsSync(localData) ? localData : undefined
}

async function preview() {
  const remote = process.env.MAP_DATA_URL?.trim()
  if (!fixture && remote) return startDemo(remote)
  const root = dataRoot()
  const reader = createMapDataServer({ dataRoot: root, displayRoot: process.env.MAP_DISPLAY_ROOT?.trim() })
  reader.listen(0, '127.0.0.1')
  await once(reader, 'listening')
  const origin = 'http://127.0.0.1:' + reader.address().port
  try {
    console.log(root ? '读取本机地图目录' : '使用内置演示数据')
    const demo = await startDemo(origin, fixture ? '' : process.env.MAP_MANAGER_URL)
    demo.once('close', () => reader.close())
    return demo
  } catch (error) {
    reader.close()
    throw error
  }
}

const demo = await preview()
process.once('SIGINT', () => demo.close())
process.once('SIGTERM', () => demo.close())
