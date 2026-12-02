import { MapDataClient, VectorMap } from 'nanbei-luduo-map-sdk'

const element = id => document.getElementById(id)
const client = new MapDataClient('/v1')
let regions = []
let map
let initialCatalog = true
let importedRegion
const notice = text => { element('message').textContent = text }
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

function applyLinkedView() {
  const match = /^#map=([^/]+)\/([^/]+)\/([^/]+)$/.exec(location.hash)
  if (!match || !map) return
  const [zoom, lat, lon] = match.slice(1).map(Number)
  if (![zoom, lat, lon].every(Number.isFinite) || zoom < 0 || zoom > 22
    || Math.abs(lat) > 85.05113 || Math.abs(lon) > 180) return
  initialCatalog = false
  map.setView({ center: [lon, lat], zoom })
  element('view').textContent = 'z' + zoom.toFixed(1)
}

function catalogChanged(packages) {
  regions = packages
  if (initialCatalog && regions.length) map.setView(initialView(regions))
  initialCatalog = false
  layers()
  element('attribution').textContent = [...new Set(regions.map(r => r.attribution).filter(Boolean))].join(' · ')
}

function showStatus(status) {
  const loading = element('loading')
  loading.classList.toggle('visually-hidden', status.coverage === 'none')
  loading.textContent = status.coverage === 'none' ? 'No Data'
    : status.coverage === 'loading' ? '正在读取地图'
    : status.coverage === 'error' ? '读取地图失败' : '已载入瓦片 ' + status.visibleTiles
}

element('search').onsubmit = async event => {
  event.preventDefault()
  try {
    const { results } = await client.search({ q: element('query').value })
    map.setSearchHighlights(results)
    element('results').replaceChildren(...results.map(row => {
      const li = document.createElement('li')
      const button = document.createElement('button')
      button.textContent = row.name
      button.onclick = () => {
        map.setSearchHighlights(results, row.id)
        map.setView({ center: [row.lon, row.lat], zoom: Math.max(3, map.getView().zoom) })
      }
      li.append(button)
      return li
    }))
    notice('找到 ' + results.length + ' 个地点')
  } catch (error) { report(error) }
}
element('points').onchange = layers
element('heat').onchange = layers
element('areas').onchange = layers
element('lines').onchange = layers
element('theme').onchange = () => map.setTheme(element('theme').value)
async function update(rollback) {
  const form = new FormData()
  if (rollback && !importedRegion) return
  if (!rollback) {
    const file = element('zip').files[0]
    if (!file) throw new Error('请选择 ZIP 区域包')
    form.append('file', file)
  }
  const suffix = rollback ? 'vector-package-rollback/' + encodeURIComponent(importedRegion) : 'vector-packages'
  const response = await fetch('/manage/map/' + suffix, { method: 'POST',
    headers: { Authorization: 'Bearer ' + element('token').value }, body: rollback ? undefined : form })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error?.details?.reason ?? body.error?.message ?? '更新失败')
  importedRegion = rollback ? undefined : body.data.region_code
  element('rollback').disabled = !importedRegion
  await map.refreshCatalog()
  notice('当前版本 ' + body.data.package_version)
}
element('install').onclick = () => update(false).catch(report)
element('rollback').onclick = () => update(true).catch(report)
fetch('/config.json').then(r => r.json()).then(config => { element('management').hidden = !config.management }).catch(report)
try {
  map = new VectorMap({ canvas: element('map'), ...client.mapOptions(), onCatalogChange: catalogChanged,
    onError: report, onStatus: showStatus,
    onViewChange: view => { initialCatalog = false; element('view').textContent = 'z' + view.zoom.toFixed(1) },
    onFeatureClick: hit => { if (hit) notice(hit.feature?.properties?.name ?? hit.layer ?? '已选中底图要素') },
  })
  applyLinkedView()
  window.addEventListener('hashchange', applyLinkedView)
} catch (error) { report(error) }
window.addEventListener('pagehide', () => map?.destroy(), { once: true })
