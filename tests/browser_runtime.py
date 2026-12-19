"""在实际 WebGL2 上验证生命周期、公开事件、字体加载、地图版本更新和地形。"""
import os
from contextlib import ExitStack

from playwright.sync_api import sync_playwright

from browser_component import open_host
from browser_smoke import ROOT, free_port, start


def mount(page, *, fail=False):
    page.evaluate("""fail => {
      window.calls = []; window.errors = []; window.coverage = []
      window.version = 'v1'; window.conflict = fail
      window.baseline = document.fonts.size
      window.map = new sdk.VectorMap({
        ...client.mapOptions(), canvas: document.querySelector('canvas'),
        maxConcurrent:2, maxCachedTiles:1, maxPreparedTiles:1,
        initialView:{center:[0,0],zoom:1},
        fetchImpl: async (url, init) => {
          url = String(url)
          calls.push(url)
          if (url.endsWith('/catalog')) {
            const raw = await (await fetch(url, init)).json()
            const row = raw.packages[0]
            row.package_version = version
            row.terrain = {enabled:true, min_zoom:0, max_zoom:0, format:'float32',
              tile_path:'/v1/packages/fixture-region/terrain/{z}/{x}/{y}.dem'}
            row.bbox = [-52,-40,52,40]
            return Response.json(raw)
          }
          if (url.includes('/terrain/')) {
            const value = version === 'v1' ? 800 : 1600
            return new Response(new Float32Array([0,10,20,0,value,20,0,10,20]))
          }
          if (url.includes('.mvt')) {
            if (conflict) return new Response(null, {status:409})
            url = url.split('?')[0]
          }
          return fetch(url, init)
        },
        onError:e=>errors.push(e.message)
      })
      map.on("coveragechange", rows=>coverage.push(rows.map(row=>row.package_version)))
    }""", fail)


def terrain_and_catalog(page):
    result = page.evaluate("""async () => {
      const idle = () => map.whenIdle({timeoutMs:8000})
      const plan = await idle()
      const visible = map.getVisiblePackages()
      visible[0].bbox[0] = 20
      const west = map.getVisiblePackages()[0].bbox[0]
      const flat = [map.getElevation([0,0]), calls.filter(u=>u.includes('/terrain/')).length]
      map.setView({pitch:48,bearing:32})
      const scene = await idle()
      const mountain = map.getElevation([0,0])
      const pixel = map.project([1,2])
      const p = map.unproject(pixel)
      const gl = map.getCanvas().getContext('webgl2')
      const gpu = gl.getError()
      const first = map.getProfile().renderer.prepareCount
      map.renderNow()
      const second = map.getProfile().renderer.prepareCount
      version = 'v2'
      await map.refreshCatalog()
      await idle()
      const updated = map.getElevation([0,0])
      map.setView({pitch:0, bearing:0, zoom:5, center:[120,0]})
      const outside = await idle()
      const faces = document.fonts.size - baseline
      const fonts = calls.filter(u => u.includes('.woff2'))
      map.destroy(); map.destroy()
      return {plan,scene,west,flat,mountain,updated,p,gpu,first,second,coverage,errors,outside,
        fonts,faces,left:document.fonts.size-baseline}
    }""")
    assert result["plan"]["visibleTiles"] == 1 and result["scene"]["errors"] == 0, result
    assert result["flat"] == [None, 0] and result["west"] == -52, result
    assert result["gpu"] == 0 and result["second"] == result["first"], result
    assert [result["mountain"], result["updated"]] == [800, 1600], result
    assert abs(result["p"][0] - 1) < 0.001 and abs(result["p"][1] - 2) < 0.001, result
    assert result["coverage"] == [["v1"], ["v2"], []], result
    assert result["outside"]["coverage"] == "none" and result["outside"]["visibleTiles"] == 0, result
    assert result["faces"] == 2 and result["left"] == 0, result
    assert result["fonts"] and all("?sha256=" in url for url in result["fonts"]), result
    assert not result["errors"], result


def persistent_conflict(page):
    result = page.evaluate("""async () => {
      const before = await map.whenIdle({timeoutMs:5000})
      const count = calls.filter(url=>url.endsWith('/catalog')).length
      conflict = false
      await map.refreshCatalog()
      const after = await map.whenIdle({timeoutMs:5000})
      map.destroy()
      return {before,after,count}
    }""")
    assert result["before"]["errors"] == 1 and result["count"] == 2, result
    assert result["after"]["errors"] == 0 and result["after"]["visibleTiles"] == 1, result


def resource_lifecycle(page):
    result = page.evaluate("""async () => {
      await map.whenIdle()
      const color = [0.8,0.3,0.2,1]
      map.setNetworkOverlayGroup('both',[{coordinates:[[-14,0],[14,0]],width:3,color}],
        [{lon:0,lat:0,radius:7,fill:color}])
      const before = map.getNetworkTriangleCount()
      map.clearNetworkOverlayGroup('both')
      const after = map.getNetworkTriangleCount()
      const all = []
      map.on('viewchange',()=>{ throw new Error('host error') })
      map.on('viewchange',e=>all.push(e.zoom))
      map.setView({zoom:2})
      const controller = new AbortController()
      const wait = map.whenIdle({signal:controller.signal}).catch(e=>e.name)
      controller.abort()
      const canceled = await wait
      await map.whenIdle()
      const old = map.getProfile().drawCount
      map.destroy()
      const canvas = document.querySelector('canvas')
      let aborted = 0
      const second = new sdk.VectorMap({
        ...client.mapOptions(),canvas,
        fetchImpl: (url, {signal})=>new Promise((_, reject) => {
          signal.addEventListener('abort',()=>{aborted++;reject(signal.reason)},{once:true})
        }),
        onError:e=>errors.push(String(e))
      })
      const timeout = await second.whenIdle({timeoutMs:35}).catch(e=>e.name)
      const pending = second.whenIdle().catch(e=>e.name)
      second.destroy()
      map.renderNow()
      const later = await pending
      second.destroy()
      return {before,after,all,canceled,aborted,timeout,later,old,now:map.getProfile().drawCount,errors}
    }""")
    assert result["before"] > 0 and result["after"] == 0, result
    assert result["canceled"] == result["later"] == "AbortError", result
    assert result["timeout"] == "TimeoutError" and result["aborted"] == 3, result
    assert result["errors"] == ["host error"] and result["all"] == [2], result
    assert result["now"] == result["old"], result


def context_restore(page):
    page.evaluate("""async () => {
      map.setView({pitch:40})
      await map.whenIdle()
      window.gpu = map.getCanvas().getContext('webgl2')
      window.ext = gpu.getExtension('WEBGL_lose_context')
      window.gpuEvents = []
      map.on('contextlost', () => gpuEvents.push('lost'))
      map.on('contextrestored', () => gpuEvents.push('restored'))
      ext.loseContext()
    }""")
    page.wait_for_function("gpuEvents.includes('lost')", timeout=5000)
    page.evaluate("ext.restoreContext()")
    page.wait_for_function("gpuEvents.includes('restored')", timeout=8000)
    result = page.evaluate("""async () => {
      const status = await map.whenIdle({timeoutMs:10000})
      const value = [gpuEvents, status.visibleTiles, map.getElevation([0,0]), gpu.getError(), errors]
      map.destroy()
      return value
    }""")
    assert result == [["lost", "restored"], 1, 800, 0, []], result


def input_and_size(page):
    baseline = page.evaluate("""async () => {
      await map.whenIdle()
      window.clicks = 0
      map.on("featureclick", () => clicks++)
      const c = map.getCanvas()
      return [c.clientWidth, c.clientHeight, c.tabIndex, c.style.touchAction]
    }""")
    assert baseline == [580, 380, 0, "none"], baseline
    page.mouse.move(130, 170)
    page.mouse.down()
    page.mouse.move(200, 230, steps=6)
    page.mouse.up()
    assert page.evaluate("clicks") == 0
    page.mouse.click(240, 140)
    assert page.evaluate("clicks") == 1
    page.evaluate("""() => {
      map.setView({center:[0,0], zoom:5, bearing:20, pitch:0})
      window.anchor = map.unproject([155, 172])
    }""")
    page.mouse.move(155, 172)
    page.mouse.wheel(0, -250)
    page.wait_for_function("map.getView().zoom > 5")
    src = page.evaluate("map.project(anchor)")
    assert abs(src[0] - 155) < 0.01 and abs(src[1] - 172) < 0.01, src
    page.locator("canvas").focus()
    before = page.evaluate("map.getView()")
    page.keyboard.press("ArrowRight")
    page.keyboard.press("=")
    after = page.evaluate("map.getView()")
    assert after["zoom"] > before["zoom"] and after["center"] != before["center"]
    gestures = page.evaluate("""async () => {
      const c = map.getCanvas()
      const pointer = (name, id, x) => c.dispatchEvent(new PointerEvent(name, {
        bubbles:true, pointerType:'touch', pointerId:id, clientX:x, clientY:100
      }))
      const z = map.getView().zoom
      const at = map.unproject([250,100])
      pointer('pointerdown', 41, 200)
      pointer('pointerdown', 42, 300)
      pointer('pointermove', 42, 400)
      pointer('pointerup', 42, 400)
      pointer('pointerup', 41, 200)
      const [x,y] = map.project(at)
      const delta = map.getView().zoom - z
      map.fitBounds([-1,-1,1,1], {padding:30})
      await map.whenIdle()
      const fitted = map.project([1,1])
      map.destroy()
      const attrs = [c.style.width,c.style.height,c.getAttribute('tabindex'),c.style.touchAction]
      c.style.width = '400px'
      c.style.height = '180px'
      c.style.touchAction = 'pan-y'
      c.tabIndex = 5
      const other = new sdk.VectorMap({canvas:c,interactive:false,overlay:true})
      const previous = JSON.stringify(other.getView())
      c.dispatchEvent(new WheelEvent("wheel",{deltaY:100}))
      c.dispatchEvent(new KeyboardEvent("keydown",{key:"+"}))
      const still = previous === JSON.stringify(other.getView())
      other.destroy()
      return {x,y,delta,fitted,attrs,still,client:[c.clientWidth,c.clientHeight,c.tabIndex,c.style.touchAction]}
    }""")
    assert abs(gestures["delta"] - 1) < 0.001, gestures
    assert abs(gestures["x"] - 300) < 0.01 and abs(gestures["y"] - 100) < 0.01, gestures
    assert 29.99 <= gestures["fitted"][0] <= 550.01 and 29.99 <= gestures["fitted"][1] <= 350.01
    assert gestures["attrs"] == ["", "", None, ""] and gestures["still"], gestures
    assert gestures["client"] == [400, 180, 5, "pan-y"], gestures


def vertex_state(page):
    values = page.evaluate("""async () => {
      await map.whenIdle()
      map.destroy()
      const c = document.createElement('canvas')
      const renderer = new sdk.WebGL2Renderer(c)
      const gl = c.getContext('webgl2')
      const layers = [{name:'transportation',extent:4096,features:[{
        type:'line',properties:{class:'primary'},geometry:[[[5,5],[100,40]]]
      }]}]
      const matrix = {a:1,b:0,c:0,d:0,e:1,f:0}
      const stats = renderer.renderTile(layers,matrix,undefined,undefined,'A',15)
      const line = gl.getError()
      renderer.setTheme('dark')
      renderer.renderSearchHighlights([{x:25,y:15,active:true}])
      const overlay = gl.getError()
      renderer.renderTile(layers,matrix,undefined,undefined,'B',15)
      renderer.invalidatePrepared()
      renderer.renderHeatmap([{x:55,y:45,weight:1}],sdk.resolveHeatmapOptions())
      const heat = gl.getError()
      renderer.destroy()
      return {stats,line,overlay,heat,end:gl.getError()}
    }""")
    assert values["stats"]["lines"] > 0, values
    assert all(values[key] == 0 for key in ("line", "overlay", "heat", "end")), values


def remount_canvas(page):
    values = page.evaluate("""async () => {
      await map.whenIdle()
      map.destroy()
      Object.defineProperty(window, 'devicePixelRatio', {value:2, configurable:true})
      const c = document.createElement('canvas')
      c.setAttribute('width', '265')
      const root = document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'})
      root.appendChild(c)
      const snapshots = []
      for (let i=0; i<3; i++) {
        const instance = new sdk.VectorMap({canvas:c,overlay:true})
        instance.resize()
        const size = [c.clientWidth,c.clientHeight,c.width,c.height]
        instance.destroy()
        snapshots.push([...size,c.getAttribute('width'),c.getAttribute('height'),c.style.width,c.style.height])
      }
      c.style.display = 'none'
      const next = new sdk.VectorMap({canvas:c,overlay:true})
      c.style.display = 'block'
      next.resize()
      const visible = [c.clientWidth,c.clientHeight]
      c.setAttribute('width', '501')
      c.style.height = '200px'
      next.destroy()
      return {snapshots,visible,changed:[c.getAttribute('width'),c.style.height]}
    }""")
    assert values["snapshots"] == [[265, 150, 530, 300, "265", None, "", ""]] * 3, values
    assert values["visible"] == [265, 150], values
    assert values["changed"] == ["501", "200px"], values


def run(browser, demo, api):
    for action in (remount_canvas, vertex_state, terrain_and_catalog, persistent_conflict, resource_lifecycle, context_restore, input_and_size):
        page = open_host(browser, demo, api)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: errors.append(msg.text) if 'GL_INVALID' in msg.text else None)
        mount(page, fail=action is persistent_conflict)
        action(page)
        assert not errors, errors
        page.close()
        print(action.__name__, "passed")


def main():
    with ExitStack() as stack:
        reader, site = free_port(), free_port()
        api, demo = f"http://127.0.0.1:{reader}", f"http://127.0.0.1:{site}"
        start(stack, ROOT / "services/map-data", "server.mjs", {
            "MAP_DATA_HOST": "127.0.0.1", "MAP_DATA_PORT": str(reader), "MAP_DATA_ROOT": "",
            "MAP_DATA_CORS_ORIGIN": demo, "MAP_DATA_CORS_HEADERS": "X-Tenant",
        }, api + "/readyz")
        start(stack, ROOT / "apps/demo", "server.mjs", {
            "PORT": str(site), "MAP_DATA_URL": api,
        }, demo)
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROME_PATH"),
                                     args=["--enable-unsafe-swiftshader"])
        stack.callback(browser.close)
        run(browser, demo, api)


if __name__ == "__main__":
    main()
