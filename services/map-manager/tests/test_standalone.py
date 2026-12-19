"""Standalone deployment with its own credentials and state database."""
import importlib.util
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory


class StandaloneTests(unittest.TestCase):
    def test_manager_protects_operations_without_a_host_user(self):
        self.assertIsNotNone(importlib.util.find_spec("luduo_manager"))
        from luduo_manager import create_app
        with TemporaryDirectory() as temp:
            app = create_app(Path(temp), Path(temp) / "packages", "local-admin")
            self.addCleanup(app.extensions["db_engine"].dispose)
            self.assertTrue((Path(temp) / "packages").is_dir())
            client = app.test_client()
            health = client.get("/healthz")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json["service"], "map-manager")
            self.assertEqual(health.json["status"], "ok")
            self.assertRegex(health.headers["X-Correlation-ID"], r"^[0-9a-f-]{36}$")
            supplied = client.get(
                "/healthz",
                headers={"X-Correlation-ID": "demo-request_01"},
            )
            self.assertEqual(supplied.headers["X-Correlation-ID"], "demo-request_01")
            unsafe = client.get(
                "/healthz",
                headers={"X-Correlation-ID": "请求-标识"},
            )
            self.assertRegex(unsafe.headers["X-Correlation-ID"], r"^[0-9a-f-]{36}$")
            ready = client.get("/readyz")
            self.assertEqual(ready.status_code, 200)
            self.assertEqual(ready.json["status"], "ready")
            endpoint = "/manage/map/vector-packages"
            self.assertEqual(client.get(endpoint).status_code, 401)
            response = client.get(endpoint, headers={"Authorization": "Bearer local-admin"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json["data"], [])
            app.extensions["db_engine"].dispose()
