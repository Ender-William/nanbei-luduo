"""在不同屏幕和覆盖范围内验证 Demo 的图层能力、搜索顺序和离线边界。"""
import os
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from browser_smoke import ROOT, free_port, start

WEST = {"region_code": "WEST", "region_name": "W", "package_version": "A",
        "bbox": [-20, -10, 0, 10], "min_zoom": 0, "max_zoom": 0,
        "attribution": "First source", "style_profile": "default-light",
        "style_profiles": ["default", "outdoors"], "vector_layers": ["base", "hiking_routes"]}
EAST = dict(WEST, region_code="EAST", region_name="E", bbox=[0, -10, 20, 10],
            style_profiles=["default", "vehicle"], vector_layers=["base", "cycling_routes"],
            attribution="Second source")


def navigate(page, view, text):
    page.evaluate("value => location.hash = value", "map=" + view)
    expect(page.locator("#attribution")).to_contain_text(text)
    expect(page.locator("#loading")).to_have_text("已载入瓦片 1")


def check_layers(page, demo):
    page.goto(demo + "/#map=8/0/-8")
    expect(page.locator("#loading")).to_have_text("已载入瓦片 1")
    hike = page.locator("#hiking")
    bike = page.locator("#cycling")
    expect(hike).to_be_enabled()
    expect(bike).to_be_disabled()
    hike.check()
    navigate(page, "8/0/8", "Second source")
    expect(page.locator("#attribution")).not_to_contain_text("First source")
    expect(hike).to_be_disabled()
    expect(bike).to_be_enabled()
    bike.check()
    page.evaluate("location.hash = 'map=8/0/50'")
    expect(page.locator("#loading")).to_have_text("No Data")
    expect(bike).to_be_disabled()
    navigate(page, "8/0/-8", "First source")
    expect(hike).to_be_checked()
    expect(hike).to_be_enabled()
    expect(page.get_by_label("已安装区域")).to_have_count(0)


def check_search(page):
    pending = []
    page.route("**/v1/search**", lambda r: pending.append(r))
    page.expose_function("received", lambda: len(pending))
    reached = lambda count: page.wait_for_function("async n => (await received()) >= n", arg=count)
    query = page.get_by_label("地点检索")
    query.fill("first")
    query.press("Enter")
    reached(1)
    query.fill("second")
    query.press("Enter")
    reached(2)

    def result(name):
        return {"results": [{"name": name, "lon": 5, "lat": 1, "id": name, "category": "tourism", "distance_km": 0.42}]}

    pending[1].fulfill(json=result("chosen"))
    pending[0].fulfill(json=result("expired"))
    expect(page.get_by_role("button", name="chosen")).to_be_visible()
    expect(page.locator("#results")).not_to_contain_text("expired")
    expect(page.locator("#results")).to_contain_text("420 m")
    page.get_by_label("按距离排序").check()
    reached(3)
    payload = pending[-1].request.post_data_json
    assert payload["sort"] == "distance" and -8.001 < payload["lon"] < -7.999, payload
    pending[-1].fulfill(json=result("nearest"))
    expect(page.get_by_role("button", name="nearest")).to_be_visible()
    query.press("Escape")
    expect(page.locator("#results")).to_be_empty()
    expect(query).to_have_value("")
    query.fill("none")
    query.press("Enter")
    reached(4)
    pending[-1].fulfill(json={"results": []})
    expect(page.locator("#search-state")).to_contain_text("没有找到")
    query.press("Escape")


def check_management(page, demo):
    page.route("**/config.json", lambda r: r.fulfill(json={"management": True}))
    calls = []

    def update(route):
        req = route.request
        calls.append((req.method, req.url.rsplit("/", 1)[-1], req.headers.get("authorization")))
        route.fulfill(json={"data": {"region_code": "WEST", "package_version": "B" if len(calls) == 1 else "A"}})

    page.route("**/manage/map/**", update)
    page.goto(demo + "/?management=enabled#map=8/0/-8")
    expect(page.locator("#management summary")).to_be_visible()
    page.locator("#management summary").click()
    page.locator("#install").click()
    expect(page.locator("#update-state")).to_contain_text("令牌")
    token = page.locator("#token")
    token.fill("test-token")
    page.locator("#zip").set_input_files({"name": "test.zip", "mimeType": "application/zip", "buffer": b"test"})
    page.locator("#install").click()
    expect(page.locator("#update-state")).to_have_text("当前版本 B")
    expect(token).to_have_value("")
    expect(page.locator("#rollback")).to_be_enabled()
    token.fill("test-token")
    page.locator("#rollback").click()
    expect(page.locator("#update-state")).to_have_text("当前版本 A")
    expect(page.locator("#rollback")).to_be_disabled()
    expect(token).to_have_value("")
    assert calls == [("POST", path, "Bearer test-token") for path in ("vector-packages", "WEST")], calls


def check_layout(page, width, height):
    bounds = page.locator("canvas").bounding_box()
    assert bounds["width"] == width and bounds["height"] == height, bounds
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if width <= 640 or height <= 440:
        expect(page.locator("#panel-toggle")).to_have_attribute("aria-expanded", "false")
        page.locator("#panel-toggle").click()
    expect(page.locator("#layers")).to_be_visible()
    page.get_by_label("地图配色").select_option("dark")
    expect(page.locator("html")).to_have_attribute("data-theme", "dark")
    outdoors = page.locator('input[value="outdoors"]')
    outdoors.check()
    expect(outdoors).to_be_checked()
    page.locator("#panel-toggle").click()
    expect(page.locator("#layers")).not_to_be_visible()
    page.locator("#zoom-in").click()
    expect(page.locator("#view")).to_have_text("z9.0")
    page.locator("#zoom-out").click()
    expect(page.locator("#view")).to_have_text("z8.0")
    page.locator("#map").focus()
    page.keyboard.press("ArrowLeft")
    expect(page.locator("#coordinates")).not_to_be_empty()
    expect(page.locator("#scale")).not_to_be_empty()
    assert page.locator("#map").evaluate("el => el.width <= el.clientWidth * 2 + 1")


def unobstructed(locator):
    rect = locator.evaluate("""el => {
        const {left, top, right, bottom} = el.getBoundingClientRect()
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
        return {left, top, right, bottom, seen: top >= 0 && left >= 0 && right <= innerWidth &&
                bottom <= innerHeight && el.contains(hit), hit: hit?.id}
    }""")
    assert rect["seen"], (locator, rect)


def check_compact(page, demo):
    long_text = "公共地理数据工作组 " * 150 + "END"
    page.route("**/v1/catalog", lambda r: r.fulfill(json={"packages": [
        dict(WEST, attribution="© OpenStreetMap contributors · " + long_text),
        dict(EAST, attribution=long_text),
    ]}))
    page.goto(demo + "/?long-credits#map=8/0/-8")
    expect(page.locator("#loading")).to_have_text("已载入瓦片 1")
    toggle = page.locator("#panel-toggle")
    expect(toggle).to_have_attribute("aria-expanded", "false")
    for button in page.locator("#tools button").all():
        unobstructed(button)
    toggle.click()
    if page.viewport_size["height"] == 568:
        assert page.locator("#capabilities").evaluate("""el => el.getBoundingClientRect().bottom <=
            document.querySelector('#settings').getBoundingClientRect().bottom"""), "clipped coverage"
    page.locator("#heat").check(timeout=3000)
    unobstructed(page.locator("#heat"))
    page.keyboard.press("Escape")
    expect(toggle).to_be_focused()
    expect(page.locator("#settings")).to_be_hidden()
    check_credits(page, long_text)
    page.evaluate("location.hash = 'map=8/0/8'")
    expect(page.locator("#attribution")).not_to_contain_text("OpenStreetMap")
    check_credits(page, long_text)
    unobstructed(page.locator("#query"))
    unobstructed(page.locator("#copy"))
    check_small_search(page)


def check_small_search(page):
    rows = [{"name": f"Destination {i}", "lon": 8, "lat": 1, "id": str(i), "category": "tourism"} for i in range(8)]
    page.route("**/v1/search**", lambda r: r.fulfill(json={"results": rows}))
    page.locator("#panel-toggle").click()
    page.locator("#query").fill("Destination")
    page.locator("#query").press("Enter")
    expect(page.locator("#results button")).to_have_count(8)
    expect(page.locator("#settings")).to_be_hidden(timeout=1000)
    first = page.locator("#results button").first
    assert first.evaluate("""el => el.getBoundingClientRect().bottom <=
        document.querySelector("#search").getBoundingClientRect().bottom"""), "clipped first result"
    for button in page.locator("#results button").all():
        button.click(trial=True, timeout=3000)
        unobstructed(button)
    page.locator("#results button").last.click(timeout=3000)
    expect(page.locator("#map")).to_be_focused()
    expect(page.locator("#place-name")).to_have_text("Destination 7")
    unobstructed(page.locator("#close-place"))
    page.locator("#close-place").click(timeout=3000)
    expect(page.locator("#place")).to_be_hidden()


def check_credits(page, text):
    summary = page.get_by_label("查看完整数据署名")
    details = page.locator("#credit-details")
    summary.click(timeout=3000)
    expect(details).to_contain_text(text)
    unobstructed(details)
    details.focus()
    assert details.evaluate("""el => {
        el.scrollTop = el.scrollHeight
        return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1
    }""")
    page.keyboard.press("Escape")
    expect(details).to_be_hidden()
    expect(summary).to_be_focused()


def exercise(browser, demo):
    for width, height in [(1280, 840), (390, 844), (320, 568), (568, 320), (844, 390)]:
        page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=2)
        errors = []
        external = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.on("request", lambda req: external.append(req.url) if not req.url.startswith(demo + "/") else None)
        page.route("**/v1/catalog", lambda r: r.fulfill(json={"packages": [WEST, EAST]}))
        if width > 640 and height > 440:
            check_layers(page, demo)
            check_search(page)
        else:
            page.goto(demo + "/#map=8/0/-8")
            expect(page.locator("#loading")).to_have_text("已载入瓦片 1")
        check_layout(page, width, height)
        expect(page.locator("#management")).to_be_hidden()
        if width > 640 and height > 440:
            check_management(page, demo)
        else:
            check_compact(page, demo)
        assert not external and not errors, (external, errors)
        page.close()
        print("Demo", width, height, "passed")


def main():
    with ExitStack() as stack:
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        for row in (WEST, EAST):
            code = row["region_code"]
            subprocess.run(["node", str(ROOT / "tests/fixtures/make-region.mjs"),
                            str(folder / code), code, "A", ",".join(map(str, row["bbox"]))], check=True)
        reader, site = free_port(), free_port()
        api, demo = f"http://127.0.0.1:{reader}", f"http://127.0.0.1:{site}"
        start(stack, ROOT / "services/map-data", "server.mjs", {
            "MAP_DATA_HOST": "127.0.0.1", "MAP_DATA_PORT": str(reader), "MAP_DATA_ROOT": str(folder),
        }, api + "/readyz")
        start(stack, ROOT / "apps/demo", "server.mjs", {"PORT": str(site), "MAP_DATA_URL": api}, demo)
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROME_PATH"), args=["--enable-unsafe-swiftshader"])
        stack.callback(browser.close)
        exercise(browser, demo)


if __name__ == "__main__":
    main()
