"""离线管理镜像仅携带源码和锁定的 Python 依赖，密钥由运行时提供。"""
import tempfile
import unittest
from pathlib import Path

from luduo_manager.__main__ import admin_token

ROOT = Path(__file__).resolve().parents[1]


class ManagerImageTest(unittest.TestCase):
    def test_no_state_or_credentials_in_build_inputs(self):
        text = (ROOT / "Dockerfile").read_text("utf8")
        self.assertIn("uv sync --locked", text)
        self.assertIn("USER", text)
        self.assertIn("/readyz", text)
        self.assertNotIn("COPY . ", text)
        self.assertNotIn("MAP_ADMIN_TOKEN", text)
        ignored = (ROOT / ".dockerignore").read_text("utf8")
        self.assertEqual(ignored.splitlines()[0], "*")
        self.assertNotIn("!tests", ignored)
        self.assertIn("!luduo_sync/", ignored)

    def test_one_token_source_and_no_secret_in_errors(self):
        with tempfile.TemporaryDirectory() as temp:
            token = Path(temp) / "token"
            token.write_text("file-admin\n", "utf8")
            self.assertEqual(admin_token({"MAP_ADMIN_TOKEN_FILE": str(token)}), "file-admin")
            self.assertEqual(admin_token({"MAP_ADMIN_TOKEN": "env-admin"}), "env-admin")
            for env in [{}, {"MAP_ADMIN_TOKEN": "env-admin", "MAP_ADMIN_TOKEN_FILE": str(token)},
                        {"MAP_ADMIN_TOKEN_FILE": str(token) + "-missing"}]:
                with self.subTest(env=env), self.assertRaises(SystemExit) as exc:
                    admin_token(env)
                self.assertNotIn("file-admin", str(exc.exception))
                self.assertNotIn("env-admin", str(exc.exception))
