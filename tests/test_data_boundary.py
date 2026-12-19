"""用临时 Git 索引与伪造的小样本验证数据边界，不触碰当前项目的工作树或索引。"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AUDIT = ROOT / "tools/audit_repository.py"
INSTALL = ROOT / "tools/install_git_guard.py"


class DataBoundaryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, PYTHONUTF8="1")
        self.call("git", "init", "-q", "-b", "dev")
        self.stage("demo.md", b"# Hello")

    def call(self, *args, expected=0):
        result = subprocess.run(args, cwd=self.root, env=self.env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, encoding="utf8", errors="replace")
        self.assertEqual(result.returncode == 0, expected == 0, result.stdout)
        return result.stdout

    def stage(self, name, body):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(body)
        self.call("git", "add", "-f", "--", name)

    def test_index_catches_disguised_archives_data_and_new_fonts(self):
        self.call(sys.executable, "-S", AUDIT, "--index", "--data-only")
        for name, body in [
            ("services/map-data/assets/another.woff2", b"wOF2unexpected"),
            ("services/map-data/assets/organic-roboto-medium.woff2", b"wOF2unexpected"),
            ("services/map-data/catalog/organic-maps-regions.json",
             b'{"entries":[],"attribution":"no .mwm packages included"}'),
            ("places.txt", b'{"type":"FeatureCollection","features":[]}'),
            ("renamed.js", b'{"format":"nanbei-luduo-data-v1","items":[]}'),
            ("index.txt", b'{"region_code":"XY","package_version":"data"}'),
            ("assets/sample.png", b"png"),
            ("tileset.txt", b"SQLite format 3"),
            ("regions.md", b"PK\x03\x04"),
        ]:
            with self.subTest(name=name):
                self.stage(name, body)
                (self.root / name).write_bytes(b"clean")
                log = self.call(sys.executable, "-S", AUDIT, "--index", "--data-only", expected=1)
                self.assertIn(name, log)
                self.call("git", "restore", "--worktree", "--", name)
                self.call("git", "rm", "--cached", "-q", "--", name)

    def test_readme_screenshot_is_pinned_to_its_reviewed_path_and_bytes(self):
        name = "docs/screenshots/monaco-beausoleil.png"
        image = (ROOT / name).read_bytes()
        self.stage(name, image)
        self.call(sys.executable, "-S", AUDIT, "--index", "--data-only")
        self.stage(name, image + b"PK\x03\x04")
        report = self.call(sys.executable, "-S", AUDIT, "--index", "--data-only", expected=1)
        self.assertIn(name, report)
        self.stage(name, image)
        copy = "docs/screenshots/unreviewed.png"
        self.stage(copy, image)
        report = self.call(sys.executable, "-S", AUDIT, "--index", "--data-only", expected=1)
        self.assertIn(copy, report)

    def test_guard_rejects_force_staged_data_and_preserves_unrelated_hooks(self):
        hook = self.root / ".git/hooks/pre-commit"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text("existing", encoding="utf8")
        self.call(sys.executable, "-S", INSTALL, expected=1)
        self.assertEqual(hook.read_bytes(), b"existing")
        hook.unlink()
        self.call(sys.executable, "-S", INSTALL)
        self.call(sys.executable, "-S", INSTALL)
        self.call("git", "hook", "run", "pre-commit")
        self.stage("secret region/test.mbtiles", b"dummy")
        self.assertIn("test.mbtiles", self.call("git", "hook", "run", "pre-commit", expected=1))

    def test_external_hooks_directory_is_untouched(self):
        self.call("git", "config", "core.hooksPath", "someone-else")
        self.call(sys.executable, "-S", INSTALL, expected=1)
        self.assertFalse((self.root / "someone-else").exists())


if __name__ == "__main__":
    unittest.main()
