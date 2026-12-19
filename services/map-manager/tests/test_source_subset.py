"""管理端只接受计划内的原料路径，并在有不可用来源时保持其余项可更新。"""
import unittest

import test_source_management as fixtures
from luduo_sync.store import Store

ROOT, AUTH = fixtures.ROOT, fixtures.AUTH


class ManagedSubsetTest(unittest.TestCase):
    setUp = fixtures.SourceManagementTest.setUp
    start = fixtures.SourceManagementTest.start
    complete = fixtures.SourceManagementTest.complete
    launch = fixtures.SourceManagementTest.launch

    def add(self, name, resource):
        with self.plan.open("a", encoding="utf8") as file:
            file.write(f'"{name}" = "http://127.0.0.1:{self.server.server_port}/{resource}"\n')

    def subset(self, action, *names):
        result = self.client.post(f"{ROOT}/{action}", headers=AUTH, json={"select": list(names)})
        self.assertEqual(result.status_code, 202, result.text)
        accepted = result.json["data"]
        self.assertEqual(accepted["select"], list(names))
        return self.complete(accepted["id"])

    def test_list_known_names_without_triggering_download(self):
        self.add("terrain/supplement.json", "no-auth")
        self.assertEqual(self.client.get(ROOT + "/plan").status_code, 401)
        reply = self.client.get(ROOT + "/plan", headers=AUTH)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json["data"], {"paths": ["catalog/demo.json", "terrain/supplement.json"]})
        self.assertEqual(self.server.seen, [])
        self.assertNotIn(str(self.path), reply.text)

    def test_saved_data_survives_a_failed_full_check_and_scoped_transfer(self):
        self.add("terrain/other.json", "data")
        original = self.complete(self.launch("download"))
        self.assertEqual(original["total"], 2)
        old = Store(self.cache).verify()
        self.add("terrain/unreachable.json", "no-auth")
        self.assertEqual(self.complete(self.launch("check"))["status"], "failed")
        self.server.body = b'{"v": 2, "more": true}'
        self.server.seen.clear()
        rows = self.subset("check", "catalog/", "catalog/demo.json")
        self.assertEqual(rows["total"], 1)
        self.assertEqual([row["state"] for row in rows["items"]], ["update"])
        finished = self.subset("download", "catalog/")
        self.assertEqual((finished["status"], finished["completed"], finished["total"]), ("completed", 1, 1))
        self.assertNotEqual(original["sha256"], finished["sha256"])
        new = Store(self.cache).verify()
        self.assertEqual(new[1:], old[1:])
        self.assertNotEqual(new[0]["sha256"], old[0]["sha256"])
        self.assertTrue(all(url == "/data" and "Authorization" not in headers for _, url, headers in self.server.seen))

    def test_invalid_subsets_never_schedule_downloads(self):
        for query in ({}, [], {"select": []}, {"select": 0}, {"select": ["catalog/"], "url": "secret"},
                      {"select": [""]}, {"select": [1]}, {"select": ["catalog"]},
                      {"select": ["catalog/", "outside/"]}, {"select": ["../x"]}, {"select": ["a"] * 300},
                      {"select": ["http://127.0.0.1/"]}, {"select": ["x" * 65536]}):
            with self.subTest(query=str(query)[:70]):
                reply = self.client.post(ROOT + "/check", json=query, headers=AUTH)
                self.assertEqual(reply.status_code, 400)
        for action in ("verify", "impact", "download?select=other"):
            response = self.client.post(ROOT + "/" + action, json={"select": ["catalog/"]}, headers=AUTH)
            self.assertEqual(response.status_code, 400)
        for data in (b'null', b'{}', b'{"select":["catalog/"],"select":["catalog/"]}', b'[' * 2048):
            response = self.client.post(ROOT + "/download", data=data, content_type="application/json", headers=AUTH)
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.server.seen, [])
        self.assertFalse((self.cache / "index.json").exists())
