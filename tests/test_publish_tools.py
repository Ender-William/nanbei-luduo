"""独立工具仓库只按明示参数发布已校验便携包和预定容器。"""
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import publish_tools as delivery


class ToolFeedTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = delivery.Store(self.root / "public")
        self.windows = self.root / "portable.zip"
        with zipfile.ZipFile(self.windows, "w") as f:
            for path in ["luduo/start.cmd", "luduo/node.exe", "luduo/api.cmd", "luduo/NODE-LICENSE.txt"]:
                f.writestr(path, b"fixture")
        self.sha = delivery.digest(self.windows)

    def test_only_explicit_trusted_files_are_included(self):
        (self.root / "private.env").write_text("secret", encoding="utf-8")
        pin = delivery.publish(self.cache, self.windows, self.sha)
        item, = self.cache.verify()
        self.assertEqual(item["path"], "tool/luduo-windows-x64.zip")
        self.assertEqual(item["sha256"], self.sha)
        for sha in ["", "1" * 64]:
            with self.assertRaises(ValueError):
                delivery.publish(self.cache, self.windows, sha)
        self.assertEqual(delivery.digest(self.cache.root / "index.json"), pin)

    def test_failures_never_replace_active_index(self):
        pin = delivery.publish(self.cache, self.windows, self.sha)
        for tag in ["-o", "tag other", "../private"]:
            with self.assertRaises(ValueError):
                delivery.publish(self.cache, tag=tag)
        with patch.object(delivery, "_docker", side_effect=ValueError("missing")), self.assertRaises(ValueError):
            delivery.publish(self.cache, tag="preview")
        self.assertEqual(delivery.digest(self.cache.root / "index.json"), pin)

    def test_image_identity_is_scoped_to_the_exported_platform(self):
        def docker(*args):
            self.assertEqual(args[:3], ("inspect", "--platform", "linux/amd64"))
            self.assertEqual(len(args[3:]), 4)
            return json.dumps([{"Id": f"sha256:{i:064x}", "Os": "linux", "Architecture": "amd64"}
                               for i in range(4)])

        with patch.object(delivery, "_docker", side_effect=docker):
            ids = delivery._inspect(["read", "manager", "builder", "offline"])
        self.assertEqual(ids, [f"sha256:{i:064x}" for i in range(4)])

    def test_explicit_amd64_images_and_only_the_compose_files(self):
        def docker(*args):
            if args[0] == "inspect":
                return json.dumps([{"Id": "sha256:abc", "Os": "linux", "Architecture": "amd64"}
                                   for _ in range(4)])
            self.assertIn("linux/amd64", args)
            self.assertEqual(sum(x.startswith("nanbei-luduo-") for x in args), 4)
            Path(args[args.index("--output") + 1]).write_bytes(b"sample")
            return ""

        with patch.object(delivery, "_docker", side_effect=docker):
            delivery.publish(self.cache, tag="local")
        items = {i["path"]: i for i in self.cache.verify()}
        self.assertEqual(set(items), {"tool/luduo-linux-amd64.tar", "tool/luduo-compose.zip"})
        with zipfile.ZipFile(self.cache.blob(items["tool/luduo-compose.zip"])) as archive:
            self.assertEqual(set(archive.namelist()), {*delivery.COMPOSE, "images.env", "README.txt"})
            self.assertIn("MAP_OFFLINE_IMAGE=nanbei-luduo-offline:local", archive.read("images.env").decode())


if __name__ == "__main__":
    unittest.main()
