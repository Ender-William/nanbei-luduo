/**
 * map-data 服务端性能基线。
 *
 * 顺序采样已安装的真实区域包，报告 p50/p95/max 延迟与响应字节。
 * 检索保持 100ms 硬门槛；其余端点使用保守的本地服务预算。
 */

const BASE_URL = (process.env.MAP_DATA_URL ?? 'http://127.0.0.1:8081')
  .replace(/\/+$/, '')
const REGION = process.env.MAP_DATA_REGION ?? ''
const SAMPLES = Number(process.env.MAP_DATA_BENCH_SAMPLES ?? 50)
const WARMUP = Number(process.env.MAP_DATA_BENCH_WARMUP ?? 5)

if (!Number.isInteger(SAMPLES) || SAMPLES < 10) {
  throw new Error('MAP_DATA_BENCH_SAMPLES 必须是不小于 10 的整数')
}
if (!Number.isInteger(WARMUP) || WARMUP < 0) {
  throw new Error('MAP_DATA_BENCH_WARMUP 必须是非负整数')
}

const catalog = await getJson('/v1/catalog')
const packages = Array.isArray(catalog.packages) ? catalog.packages : []
const selected = REGION
  ? packages.find((item) => item.region_code === REGION)
  : packages[0]
if (!selected) {
  throw new Error(REGION
    ? `区域包 ${REGION} 未安装`
    : '没有可用区域包')
}

const manifest = await getJson(
  `/v1/packages/${encodeURIComponent(selected.region_code)}/manifest`,
)
const bbox = manifest.bbox ?? selected.bbox
const center = [
  (Number(bbox[0]) + Number(bbox[2])) / 2,
  (Number(bbox[1]) + Number(bbox[3])) / 2,
]
const zoom = Math.min(12, Number(manifest.max_zoom ?? 12))
const style = manifest.style_profile ?? selected.style_profile
const tile = await pickLargestTile(
  manifest.region_code,
  style,
  lonLatToTile(center[0], center[1], zoom),
)
const tilePath = `/v1/packages/${encodeURIComponent(manifest.region_code)}`
  + `/tiles/${encodeURIComponent(style)}/${tile.z}/${tile.x}/${tile.y}.mvt`

const results = []
results.push(await sample('healthz', '/healthz', 20))
results.push(await sample('catalog', '/v1/catalog', 20))
results.push(await sample(
  'manifest',
  `/v1/packages/${encodeURIComponent(manifest.region_code)}/manifest`,
  20,
))
results.push(await sample('tile', tilePath, 50))
results.push(await sample(
  'search',
  `/v1/search?q=${encodeURIComponent('Monaco')}&limit=10`,
  100,
))

const passed = results.every((row) => row.p95Ms <= row.budgetMs)
console.log(JSON.stringify({
  baseUrl: BASE_URL,
  region: manifest.region_code,
  style,
  tile,
  samples: SAMPLES,
  warmup: WARMUP,
  results,
  pass: passed,
}))
if (!passed) process.exitCode = 1

async function sample(name, path, budgetMs) {
  for (let index = 0; index < WARMUP; index += 1) {
    await request(path)
  }
  const durations = []
  const bytes = []
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now()
    const body = await request(path)
    durations.push(performance.now() - started)
    bytes.push(body.byteLength)
  }
  durations.sort((left, right) => left - right)
  bytes.sort((left, right) => left - right)
  return {
    name,
    samples: durations.length,
    p50Ms: round(percentile(durations, 0.50)),
    p95Ms: round(percentile(durations, 0.95)),
    maxMs: round(durations[durations.length - 1] ?? 0),
    p95Bytes: bytes[Math.max(0, Math.ceil(bytes.length * 0.95) - 1)] ?? 0,
    budgetMs,
  }
}

async function request(path) {
  const response = await fetch(`${BASE_URL}${path}`)
  if (!response.ok) {
    throw new Error(`${path}: ${response.status}`)
  }
  return response.arrayBuffer()
}

async function getJson(path) {
  const response = await fetch(`${BASE_URL}${path}`)
  if (!response.ok) throw new Error(`${path}: ${response.status}`)
  return response.json()
}

async function pickLargestTile(region, profile, centerTile) {
  let selected = centerTile
  let selectedBytes = 0
  const count = 2 ** centerTile.z
  for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
    for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
      const tile = {
        z: centerTile.z,
        x: Math.max(0, Math.min(count - 1, centerTile.x + offsetX)),
        y: Math.max(0, Math.min(count - 1, centerTile.y + offsetY)),
      }
      const response = await fetch(
        `${BASE_URL}/v1/packages/${encodeURIComponent(region)}`
        + `/tiles/${encodeURIComponent(profile)}`
        + `/${tile.z}/${tile.x}/${tile.y}.mvt`,
        {
          method: 'HEAD',
          headers: { 'Accept-Encoding': 'identity' },
        },
      )
      if (!response.ok) continue
      const bytes = Number(response.headers.get('content-length') ?? '0')
      if (bytes > selectedBytes) {
        selected = tile
        selectedBytes = bytes
      }
    }
  }
  return selected
}

function lonLatToTile(lon, lat, z) {
  const count = 2 ** z
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const radians = clampedLat * Math.PI / 180
  return {
    z,
    x: Math.floor((lon + 180) / 360 * count),
    y: Math.floor(
      (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * count,
    ),
  }
}

function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0
  return sorted[Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  )]
}

function round(value) {
  return Math.round(value * 100) / 100
}
