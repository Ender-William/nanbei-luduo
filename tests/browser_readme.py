"""在独立 npm 消费目录执行随包 README，验证文档、Worker、发布边界与宿主卸载。"""
import json
import os
import re
import shutil
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

import theme_layers
from browser_smoke import ROOT, free_port, start

SDK = ROOT / "packages/map-sdk"
NPM = shutil.which("npm.cmd" if os.name == "nt" else "npm")
ROOT_FILES = ("package.json", "LICENSE", "THIRD-PARTY-NOTICES.txt", "README.md")
COMPILED = re.compile(r"dist/(?:index\.js|assets/(?:search|tile)-worker-[a-zA-Z0-9_-]+\.js|types/.+\.d\.ts)")


def npm(folder, *args):
    return subprocess.check_output([NPM, *args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
                                   cwd=folder, encoding="utf8")


def consume(temp):
    stage = temp / "sdk"
    shutil.copytree(SDK / "dist", stage / "dist")
    for name in ROOT_FILES:
        shutil.copyfile(SDK / name, stage / name)
    # 即使开发者把下载物留在 dist 中，也不能被 npm pack 带走。
    for name in ("preview.zip", "maps.pbf", "assets/sample.json", "extra.js"):
        (stage / "dist" / name).write_text("private-data-marker", "utf8")
    pack, = json.loads(npm(stage, "pack", "--json", "--pack-destination", str(temp)))
    contents = {file["path"] for file in pack["files"]}
    assert set(ROOT_FILES) <= contents
    unexpected = [name for name in contents - set(ROOT_FILES) if not COMPILED.fullmatch(name)]
    assert not unexpected, unexpected
    (temp / "package.json").write_text('{"private":true,"type":"module"}', "utf8")
    npm(temp, "install", "--cache", str(temp / "empty"), str(temp / pack["filename"]))
    shutil.copyfile(ROOT / "apps/demo/server.mjs", temp / "server.mjs")
    return temp / "node_modules" / "nanbei-luduo-map-sdk" / "README.md"


def example(readme):
    parts = re.findall(r"^```js\n(.*?)^```$", readme.read_text("utf8"), re.M | re.S)
    assert len(parts) == 2
    code = "\n".join(parts)
    code = code.replace("import { MapDataClient, VectorMap } from 'nanbei-luduo-map-sdk'",
                        "const { MapDataClient, VectorMap } = await import('/sdk/index.js')")
    return """async () => {
    """ + code + """
    const gl = map.getCanvas().getContext('webgl2')
    const final = await map.whenIdle()
    const hiking = map.getLayerVisibility().hiking
    const error = gl.getError()
    let closed = false
    map.on('destroy', () => { closed = true })
    dispose()
    return { status, final, hiking, closed, error, hits: results.length, elevation }
    }"""


def exercise(browser, site, readme, real):
    page = browser.new_page()
    problems, urls = [], []
    page.on("request", lambda req: urls.append(req.url))
    page.on("pageerror", lambda exc: problems.append(str(exc)))
    page.on("console", lambda msg: problems.append(f"{msg.location}: {msg.text}") if msg.type in ("error", "warning") else None)
    page.goto(site + "/config.json")
    page.set_content("""<!doctype html><html><body><canvas id="map" style="width:100%;height:480px"></canvas>
      <small id="credits"></small></body></html>""")
    result = page.evaluate(example(readme))
    assert result["closed"] and result["hiking"] and not result["error"], result
    assert all(not result[key]["errors"] for key in ("status", "final")), result
    if real:
        assert result["hits"] and result["elevation"] is not None, result
        assert page.locator("#credits").text_content().strip()
    assert all(urlsplit(url.removeprefix("blob:")).netloc == urlsplit(site).netloc for url in urls), urls
    assert not [p for p in problems if "software WebGL" not in p and "GPU stall" not in p], problems
    print("Packed SDK README executed in an offline consumer", result)


def main():
    with ExitStack() as stack:
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        readme = consume(folder)
        real = os.getenv("LUDUO_TEST_MAPS", "")
        port, host = free_port(), free_port()
        api = f"http://127.0.0.1:{port}"
        site = f"http://127.0.0.1:{host}"
        start(stack, ROOT / "services/map-data", "server.mjs", {
            "MAP_DATA_HOST": "127.0.0.1", "MAP_DATA_PORT": str(port), "MAP_DATA_ROOT": real or theme_layers.generate(folder),
            "MAP_DISPLAY_ROOT": os.getenv("LUDUO_TEST_DISPLAY", ""),
        }, api + "/readyz")
        start(stack, folder, "server.mjs", {"PORT": str(host), "MAP_DATA_URL": api, "MAP_MANAGER_URL": ""}, site + "/config.json")
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH"), args=["--enable-unsafe-swiftshader"])
        stack.callback(browser.close)
        exercise(browser, site, readme, real)
        if not real:
            theme_layers.exercise(browser, site)


if __name__ == "__main__":
    main()
