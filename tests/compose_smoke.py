"""仅使用预装镜像，在独立的临时 Compose 项目内验证读写分离和可选的离线构建。"""
import argparse
import hashlib
import json
import os
import secrets
import subprocess
import tempfile
import time
from pathlib import Path

from update_smoke import ROOT, archive, assert_read, port, request, upload, wait_for

SMOKE_BUILD = {
    "region_code": "MC", "region_name": "Monaco", "version": "smoke-mc",
    "bounds": "7.40858,43.48382,7.59567,43.75293", "max_zoom": 14, "compact_overviews": True,
    "terrain_attribution": "Mapzen Terrain Tiles · Europe terrain data produced using Copernicus data "
                           "and information funded by the European Union - EU-DEM layers · ETOPO1 NOAA · "
                           "SRTM, GMTED2010 USGS", "terrain_floor": 0,
}


def json_ok(url, auth=None, data=None, expected=200):
    headers = {**(auth or {}), "Content-Type": "application/json"}
    status, body = request(url, data, headers)
    assert status == expected, (status, body[:500])
    result = json.loads(body)
    return result["data"] if auth else result


def wait_job(url, auth, job, limit=180):
    deadline = time.monotonic() + limit
    previous = None
    while time.monotonic() < deadline:
        row = json_ok(url + "/" + job, auth)
        stage = row.get("stage") or row["status"]
        if stage != previous:
            print("job", stage, flush=True)
            previous = stage
        assert row["status"] != "failed", row
        if row["status"] in ("completed", "succeeded"):
            return row
        time.sleep(1)
    raise TimeoutError("等待构建任务超时")


def build(env, admin, auth, read):
    raw = (Path(env["MAP_SOURCE_CACHE"]) / "index.json").read_bytes()
    pin = hashlib.sha256(raw).hexdigest()
    url = admin + "/vector-package-builds"
    args = json.dumps(dict(SMOKE_BUILD, source_index_sha256=pin)).encode()
    job = json_ok(url, auth, args, 202)
    assert job["offline"] and job["source_index_sha256"] == pin
    assert json_ok(url, auth, args, 202)["id"] == job["id"]
    wait_job(url, auth, job["id"], 600)
    current = next(p for p in json_ok(read + "/catalog")["packages"] if p["region_code"] == "MC")
    assert current["package_version"] == "smoke-mc", current
    terrain = request(read + "/packages/MC/terrain/14/8529/5973.dem")
    assert terrain[0] == 200 and len(terrain[1]) == 33 * 33 * 4, terrain[0]
    assert json_ok(read + "/search?q=Casino")["results"]
    url = admin + "/sources"
    audit = json_ok(url + "/impact", auth, b"", 202)
    impact = wait_job(url, auth, audit["id"])
    states = {r["path"]: r["state"] for r in impact["items"]}
    assert impact["sha256"] == pin and states["maps/MC.zip"] == "current", impact
    if env.get("MAP_DISPLAY_ROOT"):
        assert states["resources/display.zip"] == "current"
    print("Verified offline OSM build, DEM, search and input provenance", states)


def exchange(root, admin, auth, read):
    packages = admin + "/vector-packages"
    assert request(packages)[0] == 401
    for version in ("A", "B"):
        status, reply = upload(packages, archive(root, version), auth)
        assert status == 201, (status, reply[:200])
        assert_read(read, version)
    assert request(read + "/packages/Demo-region/tiles/default-light/0/0/0.mvt?v=A")[0] == 409
    status, reply = request(admin + "/vector-package-rollback/Demo-region", b"", auth)
    assert status == 200, (status, reply[:200])
    assert_read(read, "A")
    print("Verified manager authentication, live update, stale request and rollback", flush=True)


def setup(root, args, token):
    folder = root / "maps"
    folder.mkdir()
    folder.chmod(0o777)
    secret = root / "token"
    secret.write_text(token, "utf8")
    secret.chmod(0o644)
    env = dict(os.environ, MAP_DATA_DIR=str(folder), MAP_ADMIN_TOKEN_FILE=str(secret),
               MAP_READ_PORT=str(port()), MAP_WRITE_PORT=str(port()))
    while env["MAP_READ_PORT"] == env["MAP_WRITE_PORT"]:
        env["MAP_WRITE_PORT"] = str(port())
    command = ["docker", "compose", "-p", "luduo-test-" + secrets.token_hex(6),
               "-f", "tools/offline/compose.yml", "--profile", "management"]
    for value, key, file in [(args.sources, "MAP_SOURCE_CACHE", "builder"),
                             (args.display, "MAP_DISPLAY_ROOT", "display")]:
        env.pop(key, None)
        if value:
            env[key] = str(value.resolve(strict=True))
            command.extend(["-f", "tools/offline/compose." + file + ".yml"])
    return env, command


def verify_mounts(run):
    for gateway in ("read-port", "write-port"):
        cid = run("ps", "-q", gateway).strip()
        row = json.loads(subprocess.check_output(["docker", "inspect", cid]))[0]
        exposed = [binding for ports in row["NetworkSettings"]["Ports"].values() for binding in (ports or [])]
        assert len(exposed) == 1 and exposed[0]["HostIp"] == "127.0.0.1"
        assert row["HostConfig"]["ReadonlyRootfs"]
        assert {m["Destination"] for m in row["Mounts"]} == {"/app/forward.mjs"}
    for service in ("reader", "manager"):
        cid = run("ps", "-q", service).strip()
        row = json.loads(subprocess.check_output(["docker", "inspect", cid]))[0]
        assert row["HostConfig"]["ReadonlyRootfs"]
        assert row["Config"]["User"] not in ("", "root", "0")
        mounts = {m["Destination"]: m["RW"] for m in row["Mounts"]}
        assert mounts["/data"] == (service == "manager")
        assert not any(mounts.get(k) for k in ("/sources", "/display", "/app/catalog", "/app/assets"))
        networks = list(row["NetworkSettings"]["Networks"])
        assert len(networks) == 1
        net = json.loads(subprocess.check_output(["docker", "network", "inspect", networks[0]]))[0]
        assert net["Internal"]


def exercise(root, args):
    token = secrets.token_hex(24)
    auth = {"Authorization": "Bearer " + token}
    env, command = setup(root, args, token)

    def run(*options):
        return subprocess.check_output([*command, *options], cwd=ROOT, env=env,
                                       text=True, encoding="utf8", errors="replace")
    read = "http://127.0.0.1:" + env["MAP_READ_PORT"]
    admin = "http://127.0.0.1:" + env["MAP_WRITE_PORT"]
    try:
        run("up", "-d", "--no-build", "--pull", "never")
        wait_for(read + "/readyz")
        wait_for(admin + "/readyz")
        verify_mounts(run)
        exchange(root, admin + "/manage/map", auth, read + "/v1")
        run("restart", "manager")
        wait_for(admin + "/readyz")
        assert_read(read + "/v1", "A")
        if args.display:
            catalog = json.loads((args.display / "catalog/organic-maps-regions.json").read_bytes())
            assert json_ok(read + "/v1/catalog/regions") == catalog
        if args.sources:
            build(env, admin + "/manage/map", auth, read + "/v1")
        print("Compose offline deployment passed")
    except Exception:
        print(run("logs", "--tail=30").replace(token, "[redacted]"))
        raise
    finally:
        run("down", "--volumes", "--timeout", "8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sources", type=Path, help="按 demo.toml 准备的本地原料，启用真实构建")
    parser.add_argument("--display", type=Path, help="按 prepare_display.py 生成的显示资源")
    args = parser.parse_args()
    directory = ROOT / ".runtime"
    directory.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory, prefix="compose-") as temp:
        exercise(Path(temp), args)


if __name__ == "__main__":
    main()
