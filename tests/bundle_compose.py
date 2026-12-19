"""在独立 Compose 项目中直挂可信 ZIP，确保读取端点可用且不需要解压到宿主。"""
import argparse
import hashlib
import json
import os
import secrets
import subprocess
from pathlib import Path

from update_smoke import ROOT, port, request


def compose_media(path: Path, profile: Path, tag: str, checksum: str) -> None:
    name = "luduo-media-" + secrets.token_hex(5)
    read_port = port()
    url = f"http://127.0.0.1:{read_port}"
    env = dict(os.environ, MAP_READ_PORT=str(read_port), MAP_BUNDLE_ZIP=str(path.resolve()),
               MAP_BUNDLE_SHA256=checksum, MAP_READER_IMAGE=f"nanbei-luduo-read:{tag}",
               MAP_OFFLINE_IMAGE=f"nanbei-luduo-offline:{tag}")
    base = ["docker", "compose", "-p", name, "-f", str(profile)]

    def compose(*args):
        return subprocess.check_output([*base, *args], env=env, text=True, encoding="utf-8").strip()

    compose("config", "--quiet")
    try:
        compose("up", "--pull", "never", "--wait", "--wait-timeout", "180")
        assert request(url + "/readyz")[0] == 200
        data = json.loads(request(url + "/v1/catalog")[1])
        assert data["packages"] and request(url + "/v1/fonts/manifest.json")[0] == 200
        assert request(url + "/manage/map/vector-packages")[0] == 404
        reader = compose("ps", "-q", "reader")
        state, = json.loads(subprocess.check_output(["docker", "inspect", reader]))
        assert state["State"]["Health"]["Status"] == "healthy"
        assert state["HostConfig"]["ReadonlyRootfs"] and state["Config"]["User"] == "1000:1000"
        network, = state["NetworkSettings"]["Networks"]
        config, = json.loads(subprocess.check_output(["docker", "network", "inspect", network]))
        assert config["Internal"]
        print("Verified internal reader, health, catalog and fonts", len(data["packages"]))
    finally:
        compose("down", "--volumes", "--timeout", "5")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--compose", type=Path, default=ROOT / "tools/offline/compose.bundle.yml")
    parser.add_argument("--tag", default="local")
    args = parser.parse_args()
    with args.archive.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != args.sha256:
            parser.error("介质摘要不匹配")
    compose_media(args.archive, args.compose, args.tag, args.sha256)


if __name__ == "__main__":
    main()
