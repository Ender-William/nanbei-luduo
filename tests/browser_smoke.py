"""Exercise the demo with an installed SDK and an actual WebGL2 browser."""
import base64
import os
import socket
import subprocess
import time
import tempfile
import urllib.request
from contextlib import ExitStack
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start(stack, cwd, entry, env, url):
    process = subprocess.Popen(["node", entry], cwd=cwd, env={**os.environ, **env})
    stack.callback(process.wait, 10)
    stack.callback(process.terminate)
    for _ in range(120):
        try:
            with urllib.request.urlopen(url, timeout=1):
                return
        except OSError:
            if process.poll() is not None:
                raise RuntimeError(f"{entry} exited with {process.returncode}")
            time.sleep(0.1)
    raise RuntimeError(f"Startup timed out: {url}")


def ink_by_half(page):
    screenshot = page.locator("canvas").screenshot()
    return page.evaluate("""async png => {
      const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + png)).blob())
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')
      ctx.drawImage(image, 0, 0)
      const background = ctx.getImageData(0, 0, 1, 1).data
      const pixels = ctx.getImageData(0, 0, image.width, image.height).data
      const occupied = [new Set(), new Set()]
      for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
          if (Math.abs(pixels[4*(y*image.width+x)] - background[0]) > 20)
            occupied[Number(x >= image.width / 2)].add(y)
        }
      }
      return occupied.map(rows => [...rows].filter(y => !rows.has(y - 1)).length >= 2
        && Math.max(...rows) - Math.min(...rows) > 55)
    }""", base64.b64encode(screenshot).decode())


def exercise_pan(browser, demo_url):
    """Mount the installed SDK in a host with no catalog or package configuration."""
    page = browser.new_page(viewport={"width": 400, "height": 300})
    tiles = []
    page.on("request", lambda req: tiles.append(req.url) if ".mvt?" in req.url else None)
    page.route("**/probe", lambda route: route.fulfill(content_type="text/html", body="""
        <div style="width:256px;height:220px"><canvas style="width:100%;height:100%"></canvas></div>
        <output></output><script type="module">
        import {VectorMap} from '/sdk/index.js'
        new VectorMap({canvas:document.querySelector('canvas'),baseUrl:'/v1',
          initialView:{center:[-5,0],zoom:6},
          onStatus:s=>document.querySelector('output').value = s.coverage + ' ' + s.visibleTiles})
        </script>"""))
    page.goto(demo_url + "/probe")
    status = page.locator("output")
    expect(status).to_have_text("covered 1")
    assert any("/WEST/" in url for url in tiles) and not any("/EAST/" in url for url in tiles)

    def drag(start, end):
        page.mouse.move(start, 110)
        page.mouse.down()
        page.mouse.move(end, 110, steps=5)
        page.mouse.up()

    drag(245, 15)
    expect(status).to_have_text("covered 2")
    assert any("/EAST/" in url for url in tiles)
    drag(245, 15)
    expect(status).to_have_text("covered 1")
    drag(245, 15)
    drag(245, 15)
    expect(status).to_have_text("none 0")
    # The empty SDK canvas itself must paint the message, even without a host overlay.
    painted = ink_by_half(page)
    assert painted == [True, True], "Expected repeated No Data text in multiple rows on both sides of the empty SDK canvas"
    drag(15, 245)
    expect(status).to_have_text("covered 1")
    # Half coverage must mask the pattern even while a valid tile is still downloading.
    partial = {"region_code":"HALF", "region_name":"Half", "package_version":"A", "style_profile":"default-light",
               "min_zoom":0, "max_zoom":0, "bbox":[-5,-10,5,10]}
    page.route("**/v1/catalog", lambda r: r.fulfill(json={"packages": [partial]}))
    pending = []
    page.route("**/*.mvt?*", lambda r: pending.append(r))
    page.reload(wait_until="domcontentloaded")
    expect(status).to_have_text("covered 0")
    assert ink_by_half(page) == [True, False]
    assert pending
    pending[0].fulfill(content_type="application/vnd.mapbox-vector-tile", body=b"")
    expect(status).to_have_text("covered 1")
    assert ink_by_half(page) == [True, False]
    page.route("**/v1/catalog", lambda r: r.fulfill(json={"packages": []}))
    page.reload()
    expect(status).to_have_text("none 0")
    page.route("**/v1/catalog", lambda r: r.fulfill(status=503, json={"error": {"message": "offline"}}))
    page.reload()
    expect(status).to_have_text("error 0")
    page.close()


def main():
    with ExitStack() as stack:
        read_port, demo_port = free_port(), free_port()
        read_url = f"http://127.0.0.1:{read_port}"
        demo_url = f"http://127.0.0.1:{demo_port}"
        data = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        for region, bounds in (("WEST", "-10,-10,0,10"), ("EAST", "0,-10,10,10")):
            subprocess.run(["node", str(ROOT / "tests/fixtures/make-region.mjs"), str(data / region),
                            region, "A", bounds], check=True)
        start(stack, ROOT / "services/map-data", "server.mjs",
              {"MAP_DATA_PORT": str(read_port), "MAP_DATA_ROOT": str(data)}, read_url + "/healthz")
        demo = Path(os.environ.get("MAP_DEMO_DIR", ROOT / "apps/demo"))
        start(stack, demo, "server.mjs", {"PORT": str(demo_port), "MAP_DATA_URL": read_url}, demo_url)
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROME_PATH"),
                                     args=["--enable-unsafe-swiftshader"])
        stack.callback(browser.close)
        page = browser.new_page()
        errors, workers, responses = [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("worker", lambda worker: workers.append(worker.url))
        page.on("response", lambda response: responses.append((response.url, response.status)))
        page.goto(demo_url)
        expect(page.get_by_label("已安装区域")).to_have_count(0)
        expect(page.locator("#loading")).to_have_text("已载入瓦片 2", timeout=20000)
        expect(page.locator("#attribution")).to_contain_text("Synthetic demo data")
        page.get_by_label("地点检索").fill("Park")
        page.get_by_role("button", name="搜索").click()
        page.get_by_role("button", name="Park A").first.click()
        expect(page.locator("#view")).to_have_text("z4.2")
        page.get_by_label("区域范围").check()
        page.get_by_label("区域连线").check()
        page.get_by_label("中心热力").check()
        page.get_by_label("地图配色").select_option("dark")
        page.wait_for_load_state("networkidle")
        assert any("tile-worker-" in url for url in workers), workers
        assert any("/WEST/tiles/" in url for url, _ in responses)
        assert any("/EAST/tiles/" in url for url, _ in responses)
        for suffix in (".mvt", ".woff2", ".svg"):
            assert any(suffix in url and status == 200 for url, status in responses), suffix
        page.goto(demo_url + "/#map=10/1/1")
        expect(page.locator("#view")).to_have_text("z10.0")
        page.reload()
        expect(page.locator("#view")).to_have_text("z10.0")
        assert not errors, errors
        page.route("**/v1/catalog", lambda route: route.fulfill(
            json={"packages": []},
        ))
        page.reload()
        expect(page.locator("#loading")).to_have_text("No Data")
        assert page.locator("#loading").is_visible()
        exercise_pan(browser, demo_url)
        print("Browser loaded packaged worker, MVT, font and sprite; search, layers and theme passed.")


if __name__ == "__main__":
    main()
