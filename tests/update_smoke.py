"""Cross-process ZIP replacement while the Node reader has opened a real SQLite index."""
import hashlib
import io
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import time
import urllib.error
import urllib.request
import zipfile
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def launch(stack, command, directory, env):
    p = subprocess.Popen(command, cwd=directory, env={**os.environ, **env})
    stack.callback(p.wait, 10)
    stack.callback(p.terminate)


def request(url, data=None, headers=None, method=None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def wait_for(url, headers=None):
    for _ in range(100):
        try:
            if request(url, headers=headers)[0] == 200:
                return
        except OSError:
            pass
        time.sleep(0.1)
    raise RuntimeError("Startup timed out: " + url)


def archive(root, version):
    folder = root / version
    subprocess.run(["node", str(ROOT / "tests/fixtures/make-region.mjs"), str(folder),
                    "Demo-region", version], check=True)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for path in folder.rglob("*"):
            if path.is_file():
                z.write(path, path.relative_to(folder))
    return buf.getvalue()


def upload(url, content, auth):
    boundary = secrets.token_hex(16)
    head = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
            f'filename="package.zip"\r\nContent-Type: application/zip\r\n\r\n').encode()
    body = head + content + f"\r\n--{boundary}--\r\n".encode()
    return request(url, body, {**auth, "Content-Type": "multipart/form-data; boundary=" + boundary})


def assert_read(read, version):
    assert json.loads(request(read + "/catalog")[1])["packages"][0]["package_version"] == version
    result = request(read + "/search", b'{"q":"Park"}', {"Content-Type":"application/json"})
    assert json.loads(result[1])["results"][0]["name"] == "Park " + version, result
    status, tile = request(read + "/packages/Demo-region/tiles/default-light/0/0/0.mvt?v=" + version)
    assert status == 200 and len(tile) > 0, status
    return tile


def remote_update(stack, root, read, admin, auth):
    source = root / "remote"
    source.mkdir()
    target = source / "Demo-region.zip"
    target.write_bytes(archive(root, "C"))
    origin = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=source))
    stack.callback(origin.server_close)
    threading.Thread(target=origin.serve_forever, daemon=True).start()
    stack.callback(origin.shutdown)
    api_headers = {**auth, "Content-Type": "application/json"}
    settings = {"enabled": True, "url_template": f"http://127.0.0.1:{origin.server_port}/{{region_code}}.zip"}
    assert request(admin + "/vector-package-source", json.dumps(settings).encode(), api_headers, "PUT")[0] == 200
    payload = json.dumps({"region_code": "Demo-region"}).encode()
    check = admin + "/vector-package-updates/check"
    status, body = request(check, payload, api_headers)
    assert status == 200, body
    assert not json.loads(body)["data"]["results"][0]["update_available"]
    target.touch()
    os.utime(target, (time.time() + 60, time.time() + 60))
    assert json.loads(request(check, payload, api_headers)[1])["data"]["results"][0]["update_available"]
    job = {"region_code": "Demo-region", "region_name": "Demo",
           "expected_checksum": hashlib.sha256(target.read_bytes()).hexdigest()}
    endpoint = admin + "/vector-package-pulls"
    status, body = request(endpoint, json.dumps(job).encode(), api_headers)
    assert status == 202, body
    task_id = json.loads(body)["data"]["id"]
    for _ in range(120):
        rows = json.loads(request(endpoint, headers=auth)[1])["data"]
        row = next(r for r in rows if r["id"] == task_id)
        assert row["status"] != "failed", row
        if row["status"] == "applied":
            assert_read(read, "C")
            return
        time.sleep(0.1)
    raise AssertionError("Download did not complete")


def main():
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        root = Path(tmp)
        rp, mp = port(), port()
        token = secrets.token_hex()
        auth = {"Authorization": "Bearer " + token}
        read = f"http://127.0.0.1:{rp}/v1"
        admin = f"http://127.0.0.1:{mp}/manage/map"
        env = {"MAP_DATA_ROOT": str(root / "data"), "MAP_STATE_ROOT": str(root / "state"),
               "MAP_DATA_PORT": str(rp), "MAP_MANAGER_PORT": str(mp), "MAP_ADMIN_TOKEN": token}
        launch(stack, ["node", "server.mjs"], ROOT / "services/map-data", env)
        launch(stack, [sys.executable, "-m", "luduo_manager"], ROOT / "services/map-manager", env)
        packages = admin + "/vector-packages"
        wait_for(read + "/catalog")
        wait_for(packages, auth)
        assert request(packages)[0] == 401
        a, b = archive(root, "A"), archive(root, "B")
        status, body = upload(packages, a, auth)
        assert status == 201, body
        first = assert_read(read, "A")
        status, body = upload(packages, b, auth)
        assert status == 201, body
        assert assert_read(read, "B") != first
        assert request(read + "/packages/Demo-region/tiles/default-light/0/0/0.mvt?v=A")[0] == 409
        assert upload(packages, b"invalid archive", auth)[0] == 400
        assert_read(read, "B")
        status, body = request(admin + "/vector-package-rollback/Demo-region", b'', auth)
        assert status == 200, body
        assert assert_read(read, "A") == first
        remote_update(stack, root, read, admin, auth)
        print("Live SQLite/MVT install, rollback, HEAD check, queued HTTP download and checksum passed.")


if __name__ == "__main__":
    main()
