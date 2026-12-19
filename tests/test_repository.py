"""检查干净检出、本地改动、暂存内容和不应被发布的数据。"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AUDIT = ROOT / "tools/audit_repository.py"


class RepositoryChecks(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "-q")
        self.write("README.md", b"# Local source")
        self.write(".gitignore", b".runtime/\n*.mvt\n")
        self.git("add", "README.md", ".gitignore")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(content)

    def check_result(self, *args, rejected=None):
        result = subprocess.run([sys.executable, str(AUDIT), *args], cwd=self.root,
                                text=True, encoding="utf-8", capture_output=True)
        output = result.stdout + result.stderr
        if rejected is None:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(rejected, output)

    def test_command_is_distributed(self):
        script = json.loads((ROOT / "package.json").read_text())["scripts"]["audit:repository"]
        self.assertNotIn(".codex", script)
        self.assertIn(AUDIT.relative_to(ROOT).as_posix(), script)
        self.assertTrue(AUDIT.exists())

    def test_local_files_and_index_are_independent(self):
        self.write(".runtime/mapdata/tiles/0.mvt", b"ignored")
        self.check_result()
        self.write("draft.txt", b"SQLite format 3\x00")
        self.check_result(rejected="draft.txt")
        self.check_result("--index")
        self.git("add", "draft.txt")
        self.write("draft.txt", b"clean")
        self.check_result("--index", rejected="draft.txt")
        self.check_result()

    def test_staged_ignored_map_is_rejected(self):
        self.write("tiles/0/1.mvt", b"vector")
        self.git("add", "-f", "tiles/0/1.mvt")
        self.check_result("--index", rejected="tiles/0/1.mvt")
        self.check_result(rejected="tiles/0/1.mvt")

    def test_secret_and_map_payloads_never_print_contents(self):
        for body in [b"-----BEGIN " + b"PRIVATE KEY-----", b"ghp_" + b"a" * 36,
                     b"PK\x03\x04", b'<?xml version="1.0"?><osm version="0.6">']:
            with self.subTest(body=body[:3]):
                self.write("draft.txt", body)
                self.check_result(rejected="draft.txt")

    def test_dependencies_and_links_must_resolve(self):
        self.write("app/package.json", b'{"dependencies":{"a":"1"}}')
        self.check_result(rejected="package-lock.json")
        self.write("app/package-lock.json", b'{"packages":{"":{"dependencies":{"a":"2"}}}}')
        self.check_result(rejected="package-lock.json")
        self.write("app/package-lock.json", b'{"packages":{"":{"dependencies":{"a":"1"}}}}')
        self.write("README.md", b"[guide](docs/guide.md#test)")
        self.check_result(rejected="docs/guide.md")
        self.write("docs/guide.md", b"---\ncovers:\n  - app\n---\n# Test")
        self.check_result()

    def test_generated_environment_and_manifest_names_are_rejected(self):
        for filename in ["secret/.env", "demo/manifest.json", "demo/search.json", "dist/index.js",
                         "manual.dem", "tmp/height.hgt", "osm.xml", "map.mbtiles", "region.zip"]:
            self.write(filename, b"{}")
            self.check_result(rejected=filename)
            (self.root / filename).unlink()


if __name__ == "__main__":
    unittest.main()
