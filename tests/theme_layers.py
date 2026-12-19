"""临时构造三条分属不同图层的路线，分别核对请求、真实 WebGL 画面与卸载后的状态。"""
import base64
import json
import subprocess
from urllib.parse import parse_qs, urlsplit

from browser_smoke import ROOT

ROUTES = [("hiking", "hiking_routes", "hiking"), ("cycling", "cycling_routes", "bicycle"),
          ("subway", "transit", "subway")]
TILE = """
import { writeFileSync } from 'node:fs'
import vtpbf from 'vt-pbf'
const layers = {}
function line(layer, id, geometry, tags) {
  layers[layer] = {features: [{ type: 2, id, geometry: [geometry], tags }]}
}
line('transportation', 1, [[2048, 0], [2048, 4096]], {class: 'primary'})
JSON.parse(process.argv[2]).forEach(([, layer, route], i) => {
  const y = 1280 + i * 768
  line(layer, 10 + i, [[0, y], [4096, y]], {route, route_id: i + 100})
})
writeFileSync(process.argv[1], vtpbf.fromGeojsonVt(layers, {extent:4096, version:2}))
"""


def generate(folder):
    root = folder / "maps"
    target = root / "TEST" / "tiles" / "14" / "8192"
    target.mkdir(parents=True)
    manifest = dict(format="mvt", region_code="TEST", region_name="TEST", package_version="synthetic",
                    min_zoom=14, max_zoom=14, style_profile="default-light", attribution="Synthetic",
                    bbox=[0, -0.021972655, 0.02197265625, 0], vector_layers=["base", *[row[1] for row in ROUTES]])
    (root / "TEST" / "manifest.json").write_text(json.dumps(manifest), "utf8")
    subprocess.run(["node", "--input-type=module", "-e", TILE, str(target / "8192.mvt"), json.dumps(ROUTES)],
                   cwd=ROOT / "services/map-data", check=True)
    return str(root)


def frame(page):
    status = page.evaluate("map.whenIdle({timeoutMs: 12000})")
    assert status["coverage"] == "covered" and not status["errors"] and status["visibleTiles"], status
    assert page.evaluate("map.getCanvas().getContext('webgl2').getError()") == 0
    image = page.locator("canvas").screenshot()
    return base64.b64encode(image).decode("ascii")


def changes(page, before, after):
    return page.evaluate("""async pair => {
      const pixels = await Promise.all(pair.map(async data => {
        const view = Uint8Array.from(atob(data), c => c.charCodeAt(0))
        const bitmap = await createImageBitmap(new Blob([view], {type:'image/png'}))
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d')
        ctx.drawImage(bitmap, 0, 0)
        bitmap.close()
        return ctx.getImageData(0, 0, canvas.width, canvas.height).data
      }))
      const rows = new Set()
      let count = 0
      for (let i = 0; i < pixels[0].length; i += 4) {
        if (![0,1,2].some(j => Math.abs(pixels[0][i+j] - pixels[1][i+j]) > 5)) continue
        rows.add(Math.floor(i / 4 / 200))
        count++
      }
      return {count, rows: [...rows]}
    }""", [before, after])


def exercise(browser, site):
    page = browser.new_page(viewport={"width": 320, "height": 270}, device_scale_factor=1)
    requests = []
    page.on("request", lambda req: requests.extend(parse_qs(urlsplit(req.url).query).get("layers", [])))
    page.goto(site + "/config.json")
    page.set_content('<!doctype html><body style="margin:0"><canvas style="width:200px;height:200px"></canvas></body>')
    page.evaluate("""async () => {
      const {VectorMap, MapDataClient} = await import('/sdk/index.js')
      const client = new MapDataClient('/v1')
      window.failures = []
      window.map = new VectorMap({canvas: document.querySelector('canvas'), ...client.mapOptions(),
        initialView: {center:[0.010986328125,-0.010986328058], zoom:14},
        onError: error => failures.push(error.message)})
    }""")
    baseline = frame(page)
    assert requests == ["base"], requests
    evidence = {}
    for i, (mode, layer, _) in enumerate(ROUTES):
        page.evaluate("mode => map.setLayerEnabled(mode, true)", mode)
        delta = changes(page, baseline, frame(page))
        assert delta["count"] >= 150 and all(abs(y - (52 + i * 48)) <= 4 for y in delta["rows"]), delta
        evidence[mode] = delta["count"]
        assert requests[-1] == layer, requests
        page.evaluate("mode => map.setLayerEnabled(mode, false)", mode)
        assert changes(page, baseline, frame(page))["count"] == 0, mode
    assert requests == ["base", *[row[1] for row in ROUTES]], requests
    page.evaluate("map.setView({center:[1, 1]})")
    assert page.evaluate("map.whenIdle()")["coverage"] == "none"
    assert not page.evaluate("failures")
    page.evaluate("map.destroy()")
    page.close()
    print("Independent MVT layers, changed pixels", evidence, "off restores baseline, empty viewport verified.")
