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
            client = app.test_client()
            endpoint = "/manage/map/vector-packages"
            self.assertEqual(client.get(endpoint).status_code, 401)
            response = client.get(endpoint, headers={"Authorization": "Bearer local-admin"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json["data"], [])
            app.extensions["db_engine"].dispose()
