/** Docker 内部网不发布端口。只把本机入口的 TCP 流交给预先确定的服务。 */
import { createConnection, createServer } from 'node:net'

const endpoints = new Map([['reader', 8081], ['manager', 8082]])
const host = process.argv[2]
const port = endpoints.get(host)
if (!port) throw new Error('入口仅支持 reader 和 manager')

const IDLE_TIMEOUT_MS = 300_000

function forward(client) {
  const service = createConnection({ host, port })
  const close = () => {
    client.destroy()
    service.destroy()
  }
  for (const socket of [client, service]) {
    socket.setTimeout(IDLE_TIMEOUT_MS, close)
    socket.once('error', close)
    socket.once('close', close)
  }
  client.pipe(service).pipe(client)
}

createServer(forward).listen(port, '0.0.0.0')
