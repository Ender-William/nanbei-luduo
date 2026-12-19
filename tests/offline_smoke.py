"""发布、匿名检查和下载、无 site-packages 安装、运行、升级及回退。"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
from contextlib import ExitStack
from pathlib import Path

from update_smoke import ROOT, launch, port, request, wait_for

TOOL = ROOT / "tools/offline.py"


def cli(*args, tool=TOOL, cwd=ROOT, env=None):
    run = subprocess.run([sys.executable, "-S", str(tool), *map(str, args)], cwd=cwd,
                         check=True, stdout=subprocess.PIPE, encoding="utf8",
                         env={**os.environ, "PYTHONUTF8": "1", **(env or {})})
    return json.loads(run.stdout)


def fixture(maps, version):
    subprocess.run(["node", str(ROOT / "tests/fixtures/make-region.mjs"), str(maps / "XY"),
                    "XY", version], check=True)


def runtime(folder):
    number = port()
    base = f"http://127.0.0.1:{number}"
    with ExitStack() as stack:
        launch(stack, ["node", "start.mjs"], folder, {
            "PORT": str(number), "MAP_DATA_URL": "http://127.0.0.1:1",
            "MAP_MANAGER_URL": "http://127.0.0.1:1", "MAP_DATA_ROOT": "absent",
        })
        wait_for(base + "/readyz")
        for route in ["/", "/sdk/index.js", "/v1/fonts/manifest.json",
                      "/v1/fonts/organic-roboto-medium.woff2", "/v1/sprite/default-light.svg",
                      "/v1/packages/XY/tiles/default-light/0/0/0.mvt", "/v1/catalog/regions"]:
            status, data = request(base + route)
            assert status == 200 and data, (route, status)
        assert b"Park A" in request(base + "/v1/search?q=Park")[1]
        assert not json.loads(request(base + "/config.json")[1])["management"]
        assert request(base + "/manage/map/packages")[0] == 404


def fetch_tool(root, base, index):
    script = root / "luduo.pyz"
    row = next(item for item in index["items"] if item["kind"] == "tool")
    with urllib.request.urlopen(base + "/files/" + row["path"], timeout=10) as response:
        data = response.read()
    assert hashlib.sha256(data).hexdigest() == row["sha256"]
    script.write_bytes(data)
    return lambda *args: cli(*args, tool=script, cwd=root, env={"PYTHONPATH": ""})


def check_live(root, maps, feed, cache):
    pin = cli("publish", "--maps", maps, "--cache", feed, "--kit")["sha256"]
    number = port()
    base = f"http://127.0.0.1:{number}"
    cmd = [sys.executable, "-S", str(TOOL), "serve", "--cache", str(feed), "--port", str(number)]
    with ExitStack() as stack:
        launch(stack, cmd, ROOT, {})
        wait_for(base + "/index.json")
        check = cli("check", "--url", base, "--cache", cache, "--pin", pin)
        assert all(row["state"] == "missing" for row in check["items"])
        offline = fetch_tool(root, base, check)
        result = offline("download", "--url", base, "--cache", cache, "--pin", pin)
        assert result["sha256"] == pin
        assert all(row["state"] == "current" for row in
                   offline("check", "--url", base, "--cache", cache)["items"])
    return offline, pin


def main():
    with tempfile.TemporaryDirectory(prefix="luduo-test-") as tmp:
        root = Path(tmp)
        maps, feed, cache = (root / s for s in ("maps", "feed", "cache"))
        target = root / "installed"
        fixture(maps, "A")
        offline, pin = check_live(root, maps, feed, cache)
        assert offline("verify", "--cache", cache, "--pin", pin)["sha256"] == pin
        first = offline("deploy", "--cache", cache, "--target", target, "--pin", pin)["path"]
        runtime(Path(first))
        assert list((Path(first) / "sdk").glob("*.tgz"))
        fixture(root / "new", "B")
        cli("publish", "--maps", root / "new", "--cache", feed, "--kit")
        second = offline("deploy", "--cache", feed, "--target", target)["path"]
        assert first != second
        assert offline("rollback", "--target", target)["path"] == first
        assert offline("active", "--target", target)["path"] == first
    print("offline release smoke passed")


if __name__ == "__main__":
    main()
