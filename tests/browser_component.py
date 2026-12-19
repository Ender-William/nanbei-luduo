"""用 npm 安装后的 SDK 验证第三方宿主页面，服务和页面位于不同端口。"""
import os
from contextlib import ExitStack

from playwright.sync_api import sync_playwright

from browser_smoke import ROOT, free_port, start


def open_host(browser, demo, api):
    page = browser.new_page(viewport={"width": 680, "height": 440})
    page.goto(demo + "/config.json")
    page.wait_for_load_state("networkidle")
    page.set_content("""<!doctype html><html lang="zh">
      <style>body{margin:0}canvas{display:block;width:580px;height:380px}</style>
      <canvas></canvas><output></output></html>""")
    page.evaluate("""async api => {
      window.sdk = await import('/sdk/index.js')
      window.client = new sdk.MapDataClient(api + '/v1', {
        token:'ignored-token',
        headers:{Authorization:'Demo custom', 'X-Tenant':'demo'},
      })
    }""", api)
    return page


def cross_origin(browser, demo, api):
    page = open_host(browser, demo, api)
    errors, requests = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("request", lambda request: requests.append(request) if request.url.startswith(api) else None)
    values = page.evaluate("""async () => {
      const [health, status, catalog, places, hit] = await Promise.all([
        client.health(), client.ready(), client.catalog({}),
        client.search({q:'北京'}), client.feature({lon:0,lat:0,z:0})
      ])
      let code, trace
      try { await client.manifest('MISSING') } catch(error) {
        code = error.code
        trace = error.correlationId
      }
      window.errors = []
      window.map = new sdk.VectorMap({
        ...client.mapOptions(), canvas:document.querySelector('canvas'),
        initialView:{center:[0,0],zoom:1}, onError:err => errors.push(String(err)),
        onStatus:s=>document.querySelector('output').value = s.coverage + ' ' + s.visibleTiles,
      })
      return [health.status, status.status, catalog.length, places.results[0].name,
        hit.region_code, code, trace]
    }""")
    assert values[:-1] == ["ok", "ready", 1, "北京", "fixture-region", "MAP_DATA_PACKAGE_404"], values
    assert values[-1], "Missing cross-origin correlation ID"
    page.wait_for_function("document.querySelector('output').value === 'covered 1'")
    page.wait_for_load_state("networkidle")
    assert not errors and not page.evaluate("window.errors"), (errors, page.evaluate("window.errors"))
    check_headers(requests)
    page.evaluate("map.destroy()")
    page.close()


def check_headers(requests):
    for suffix in ["/search", "/feature", "/catalog", ".mvt", ".svg", ".woff2"]:
        matches = [req for req in requests if suffix in req.url and req.method != "OPTIONS"]
        assert matches, suffix
        for req in matches:
            headers = req.all_headers()
            assert headers.get("authorization") == "Demo custom", req.url
            assert headers.get("x-tenant") == "demo", req.url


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
        cross_origin(browser, demo, api)
        print("Cross-origin JSON, correlation IDs, credentials and packaged assets passed.")


if __name__ == "__main__":
    main()
