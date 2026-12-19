import { MapDataClient, VectorMap } from 'nanbei-luduo-map-sdk'

const element = id => document.getElementById(id)
const client = new MapDataClient('/v1')
const narrow = matchMedia('(max-width: 640px)')
const compact = matchMedia('(max-width: 640px), (max-height: 440px)')
const profiles = document.querySelectorAll('input[name="profile"]')
const routes = { hiking: 'hiking_routes', cycling: 'cycling_routes', subway: 'transit' }
const sampleCenter = [7.422, 43.734]
let regions = []
let map
let initialCatalog = true
let importedRegion
let pendingSearch
let messageTimer
let preferredProfile = 'default'

function notice(text) {
  const banner = element('message')
  banner.textContent = text
  banner.hidden = false
  clearTimeout(messageTimer)
  messageTimer = setTimeout(() => { banner.hidden = true }, 4000)
}

const report = error => notice(error.message)
const center = row => [(row.bbox[0] + row.bbox[2]) / 2, (row.bbox[1] + row.bbox[3]) / 2]
function initialView(packages) {
  const west = Math.min(...packages.map(p => p.bbox[0]))
  const south = Math.min(...packages.map(p => p.bbox[1]))
  const east = Math.max(...packages.map(p => p.bbox[2]))
  const north = Math.max(...packages.map(p => p.bbox[3]))
  const span = Math.max(east - west, north - south, 0.001)
  return { center: [(west + east) / 2, (south + north) / 2], zoom: Math.max(0, Math.log2(360 / span)) }
}

function layers() {
  if (!map) return
  const points = regions.map(row => {
    const [lon, lat] = center(row)
    return { id: row.region_code, lon, lat, color: [0.1,0.45,0.35,1], radius: 5 }
  })
  map.setPointOverlayGroup('centers', element('points').checked ? points : [])
  map.setHeatmap(element('heat').checked ? points : [])
  const features = regions.map(({ bbox: [w, s, e, n] }) => ({
    type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[w,s],[e,s],[e,n],[w,n],[w,s]]] },
  }))
  map.setGeoFillGroup('regions', element('areas').checked ? [{
    collection: { type: 'FeatureCollection', features }, colorFor: () => [0.1, 0.55, 0.4, 0.18],
  }] : [])
  const edges = regions.slice(1).map((row, i) => ({
    coordinates: [center(regions[i]), center(row)], width: 3, color: [0.06, 0.38, 0.32, 1],
  }))
  map.setNetworkOverlayGroup('connections', element('lines').checked ? edges : [], [])
}

function showExtent() {
  if (!regions.length) return notice('当前没有地图数据')
  const bounds = [0, 1, 2, 3].map(i => (i < 2 ? Math.min : Math.max)(...regions.map(row => row.bbox[i])))
  const left = narrow.matches ? 26 : element('panel').getBoundingClientRect().right + 24
  const top = narrow.matches ? 132 : 36
  const padding = innerHeight < 240 || innerWidth - left < 100 ? 0 : { left, right: 78, top, bottom: 72 }
  map.fitBounds(bounds, { padding, maxZoom: 17 })
}

function catalogChanged(packages) {
  regions = packages
  element('extent').disabled = !packages.length
  if (initialCatalog && regions.length) {
    const [lon, lat] = sampleCenter
    const hasSample = regions.some(({ bbox: [w,s,e,n], max_zoom }) =>
      max_zoom >= 12 && lon >= w && lon <= e && lat >= s && lat <= n)
    if (hasSample) map.setView({ center: sampleCenter, zoom: 15.5 })
    else if (regions.every(p => p.max_zoom === 0)) map.setView(initialView(regions))
    else showExtent()
    initialCatalog = false
  }
  layers()
}

function applyLinkedView() {
  const match = /^#map=([^/]+)\/([^/]+)\/([^/]+)$/.exec(location.hash)
  if (!match || !map) return
  const [zoom, lat, lon] = match.slice(1).map(Number)
  if (![zoom, lat, lon].every(Number.isFinite) || zoom < 0 || zoom > 22
    || Math.abs(lat) > 85.05113 || Math.abs(lon) > 180) return
  initialCatalog = false
  map.setView({ center: [lon, lat], zoom })
}

function showView({ center: [lon, lat], zoom, bearing }) {
  const metersPerPixel = 40075016.686 * Math.cos(lat * Math.PI / 180) / (256 * 2 ** zoom)
  const target = 90 * metersPerPixel
  const unit = 10 ** Math.floor(Math.log10(target))
  const length = [5, 2, 1].find(value => value * unit <= target) * unit
  element('scale').textContent = length >= 1000 ? length / 1000 + ' km' : +length.toPrecision(3) + ' m'
  element('scale').style.setProperty('--length', length / metersPerPixel + 'px')
  element('coordinates').textContent = lat.toFixed(5) + '°, ' + lon.toFixed(5) + '°'
  element('view').textContent = 'z' + zoom.toFixed(1)
  element('needle').style.transform = 'rotate(' + -bearing + 'deg)'
  element('zoom-in').disabled = zoom >= 22
  element('zoom-out').disabled = zoom <= 0
}

async function copyView() {
  const { center: [lon, lat], zoom } = map.getView()
  const link = new URL(location.pathname, location.origin)
  link.hash = 'map=' + [zoom.toFixed(3), lat.toFixed(6), lon.toFixed(6)].join('/')
  try {
    await navigator.clipboard.writeText(link.href)
    notice('已复制当前视图链接')
  } catch {
    history.replaceState(null, '', link)
    notice('可从地址栏复制当前视图链接')
  }
}

function creditLink(text, href) {
  const a = document.createElement('a')
  a.textContent = text
  a.href = href
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  return a
}

function credits(packages) {
  const text = [...new Set(packages.map(row => row.attribution).filter(Boolean))].join(' · ')
  const label = element('attribution')
  const more = element('extra-credits')
  element('credits').hidden = !text
  const standard = /OpenStreetMap/.test(text)
  const extra = text.replace(/©?\s*(OpenMapTiles|OpenStreetMap( contributors)?)/g, '').trim()
  more.hidden = standard ? !extra : text.length <= 20
  label.classList.toggle('abbreviated', !standard && !more.hidden)
  if (more.hidden) more.open = false
  element('credit-details').textContent = text
  if (!standard) return label.replaceChildren(text)
  label.replaceChildren(creditLink('© OpenStreetMap', 'https://www.openstreetmap.org/copyright'))
  if (text.includes('OpenMapTiles')) {
    label.append(' ', creditLink('© OpenMapTiles', 'https://openmaptiles.org/'))
  }
}

function setCapability(id, sources, minZoom) {
  const control = element(id)
  control.disabled = !sources.length && !(id === 'terrain' && control.checked)
  const start = Math.min(...sources.map(minZoom))
  element(id + '-hint').textContent = !sources.length ? '暂无数据' : start > 0 ? 'z' + start + ' 起' : ''
}

function applyCapabilities(packages) {
  credits(packages)
  const available = new Set(packages.flatMap(p => p.style_profiles ?? ['default']))
  for (const input of profiles) input.disabled = !available.has(input.value)
  const current = [...profiles].find(input => !input.disabled && input.value === preferredProfile)
    ?? [...profiles].find(input => !input.disabled)
  if (current && !current.checked) {
    current.checked = true
    map.setStyleProfile(current.value)
  }
  for (const [id, layer] of Object.entries(routes)) {
    const sources = packages.filter(p => p.vector_layers?.includes(layer))
    setCapability(id, sources, p => p.layer_min_zoom?.[layer] ?? p.min_zoom)
  }
  setCapability('terrain', packages.filter(p => p.terrain?.enabled), p => p.terrain.min_zoom)
  element('capabilities').textContent = packages.length
    ? '当前视野覆盖 ' + packages.length + ' 个区域，拖动地图自动切换'
    : '当前视野暂无地图数据'
}

function showStatus(status) {
  const loading = element('loading')
  loading.dataset.state = status.coverage
  loading.textContent = status.coverage === 'none' ? 'No Data'
    : status.coverage === 'loading' ? '正在读取地图'
    : status.coverage === 'error' ? '读取地图失败' : '已载入瓦片 ' + status.visibleTiles
}

function showPlace(name, description = '') {
  element('place-name').textContent = name
  element('place-description').textContent = description
  element('place').hidden = !name
}

function clearResults() {
  pendingSearch?.abort()
  pendingSearch = undefined
  element('results').replaceChildren()
  element('search-state').textContent = ''
  element('order-control').hidden = true
  map.setSearchHighlights([])
  showPlace('')
}

const categories = {
  transport: '交通', tourism: '景点', shopping: '购物', parking: '停车场', food: '食品',
  eat: '餐饮', hotel: '住宿', fuel: '加油站', water: '水域与水源', entertainment: '休闲',
  address: '地址', nightlife: '夜生活', pharmacy: '药店', hospital: '医院', children: '学校与儿童设施',
  bank: '银行', atm: '自动取款机', post: '邮政', toilet: '洗手间', police: '警局', park: '公园',
  place: '地名', recycling: '回收站', rv: '露营', secondhand: '二手商店',
}

function describePlace(row) {
  const km = row.distance_km
  const range = !Number.isFinite(km) ? '' : km < 1 ? Math.round(km * 1000) + ' m' : km.toFixed(1) + ' km'
  const category = Object.hasOwn(categories, row.category) ? categories[row.category] : row.category
  return [range, category, row.address].filter(Boolean).join(' · ')
}

function resultButton(row, results) {
  const li = document.createElement('li')
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('aria-label', row.name)
  const title = document.createElement('strong')
  const detail = document.createElement('small')
  title.textContent = row.name
  detail.textContent = describePlace(row)
  detail.id = 'place-' + results.indexOf(row)
  button.setAttribute('aria-describedby', detail.id)
  button.append(title, detail)
  button.onclick = () => {
    for (const el of element('results').querySelectorAll('button')) el.removeAttribute('aria-current')
    button.setAttribute('aria-current', 'true')
    map.setSearchHighlights(results, row.id)
    const targetZoom = regions.some(p => p.max_zoom >= 12) ? 15 : 3
    map.setView({ center: [row.lon, row.lat], zoom: Math.max(targetZoom, map.getView().zoom) })
    showPlace(row.name, detail.textContent)
    if (compact.matches) {
      element('results').replaceChildren()
      element('search-state').textContent = ''
      element('order-control').hidden = true
      expand(false)
      element('map').focus()
    }
  }
  li.append(button)
  return li
}

async function search(event) {
  event.preventDefault()
  clearResults()
  const q = element('query').value.trim()
  if (!q) return
  if (compact.matches) expand(false)
  const request = new AbortController()
  pendingSearch = request
  const status = element('search-state')
  status.textContent = '正在检索…'
  try {
    const [lon, lat] = map.getView().center
    const sort = element('nearby').checked ? 'distance' : undefined
    const { results } = await client.search({ q, limit: 8, lon, lat, sort }, { signal: request.signal })
    if (request !== pendingSearch) return
    map.setSearchHighlights(results)
    element('results').replaceChildren(...results.map(row => resultButton(row, results)))
    element('order-control').hidden = results.length === 0
    status.textContent = results.length ? '检索结果 · ' + results.length : '没有找到匹配的地点'
  } catch (error) {
    if (request === pendingSearch) status.textContent = '检索失败，' + error.message
  } finally {
    if (request === pendingSearch) pendingSearch = undefined
  }
}

function expand(open) {
  element('settings').hidden = !open
  const toggle = element('panel-toggle')
  toggle.title = open ? '收起图层' : '展开图层'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', String(open))
}

function changePitch() {
  const enabled = element('terrain').checked
  element('slope').hidden = !enabled
  element('pitch').disabled = !enabled
  element('degrees').value = element('pitch').value + '°'
  map.setView({ pitch: enabled ? Number(element('pitch').value) : 0 })
  if (!enabled) applyCapabilities(map.getVisiblePackages())
}

function setupPanels() {
  const toggle = element('panel-toggle')
  const settings = element('settings')
  const credits = element('extra-credits')
  expand(!compact.matches)
  compact.onchange = () => expand(!compact.matches)
  toggle.onclick = () => expand(settings.hidden)
  settings.onkeydown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    expand(false)
    toggle.focus()
  }
  credits.onkeydown = event => {
    if (event.key !== 'Escape' || !credits.open) return
    credits.open = false
    credits.querySelector('summary').focus()
  }
  document.addEventListener('pointerdown', event => {
    if (credits.open && !credits.contains(event.target)) credits.open = false
  })
}

function setupControls() {
  setupPanels()
  element('north').onclick = () => map.setView({ bearing: 0 })
  element('zoom-in').onclick = () => map.zoomBy(1)
  element('zoom-out').onclick = () => map.zoomBy(-1)
  element('extent').onclick = showExtent
  element('copy').onclick = copyView
  element('close-place').onclick = () => showPlace('')
  element('search').onsubmit = search
  element('nearby').onchange = () => element('search').requestSubmit()
  element('query').oninput = clearResults
  element('query').onkeydown = event => {
    if (event.key !== 'Escape') return
    element('query').value = ''
    clearResults()
  }
  for (const id of ['points', 'heat', 'areas', 'lines']) element(id).onchange = layers
  element('theme').onchange = () => {
    document.documentElement.dataset.theme = element('theme').value
    map.setTheme(element('theme').value)
  }
  element('style-profile').onchange = event => {
    preferredProfile = event.target.value
    map.setStyleProfile(preferredProfile)
  }
  for (const id of Object.keys(routes)) {
    element(id).onchange = () => map.setLayerEnabled(id, element(id).checked)
  }
  element('terrain').onchange = changePitch
  element('pitch').oninput = changePitch
  element('install').onclick = () => update(false)
  element('rollback').onclick = () => update(true)
}

async function requestUpdate(rollback) {
  const token = element('token').value.trim()
  if (!token) throw new Error('请输入管理令牌')
  const form = new FormData()
  if (!rollback) {
    const file = element('zip').files[0]
    if (!file) throw new Error('请选择 ZIP 区域包')
    form.append('file', file)
  }
  const suffix = rollback ? 'vector-package-rollback/' + encodeURIComponent(importedRegion) : 'vector-packages'
  const response = await fetch('/manage/map/' + suffix, { method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token }, body: rollback ? undefined : form })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error?.details?.reason ?? body.error?.message ?? '更新失败')
  return body.data
}

async function update(rollback) {
  if (element('install').disabled || (rollback && !importedRegion)) return
  const status = element('update-state')
  element('install').disabled = element('rollback').disabled = true
  status.textContent = rollback ? '正在回滚…' : '正在安装…'
  try {
    const data = await requestUpdate(rollback)
    importedRegion = rollback ? undefined : data.region_code
    element('zip').value = ''
    status.textContent = '当前版本 ' + data.package_version
    clearResults()
    await map.refreshCatalog().catch(() => { status.textContent += '，请刷新页面以重新读取地图' })
  } catch (error) {
    status.textContent = error.message
  } finally {
    element('token').value = ''
    element('install').disabled = false
    element('rollback').disabled = !importedRegion
  }
}

try {
  map = new VectorMap({ canvas: element('map'), ...client.mapOptions(), onCatalogChange: catalogChanged,
    onCoverageChange: applyCapabilities, onError: report, onStatus: showStatus,
    onViewChange: view => { initialCatalog = false; showView(view) },
    onFeatureClick: hit => showPlace(hit?.properties?.name ?? hit?.layer ?? '', hit?.properties?.class),
  })
  setupControls()
  applyCapabilities([])
  applyLinkedView()
  showView(map.getView())
  window.addEventListener('hashchange', applyLinkedView)
  fetch('/config.json').then(r => r.json()).then(config => {
    element('management').hidden = !config.management
  }).catch(report)
} catch (error) {
  element('loading').textContent = '地图初始化失败'
  element('loading').dataset.state = 'error'
  report(error)
}
window.addEventListener('pagehide', event => {
  element('token').value = ''
  if (event.persisted) return
  pendingSearch?.abort()
  map?.destroy()
})
window.addEventListener('pageshow', event => { if (event.persisted) map?.resize() })
