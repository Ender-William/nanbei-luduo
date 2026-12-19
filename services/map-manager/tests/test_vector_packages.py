"""矢量区域包导入、列表与可恢复删除的行为测试。"""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path

from luduo_manager.mapdata.packages import (
    VectorPackageError,
    delete_installed,
    import_zip,
    list_installed,
)

REGION = "PACK-TEST"
SEARCH_SCHEMA_SQL = """
CREATE TABLE places(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL DEFAULT 'other',
  lon REAL NOT NULL,
  lat REAL NOT NULL,
  layer TEXT NOT NULL,
  source_class TEXT NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE places_fts USING fts5(
  name,
  address,
  aliases_text,
  content='',
  tokenize='unicode61 remove_diacritics 2',
  detail=none,
  columnsize=0
);
CREATE VIRTUAL TABLE places_rtree USING rtree(
  rowid,
  min_lon,
  max_lon,
  min_lat,
  max_lat
);
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""
FAKE_SEARCH_SCHEMA_SQL = """
CREATE TABLE places(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL DEFAULT 'other',
  lon REAL NOT NULL,
  lat REAL NOT NULL,
  layer TEXT NOT NULL,
  source_class TEXT NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE places_fts(name TEXT, address TEXT, aliases_text TEXT);
CREATE TABLE places_rtree(
  rowid INTEGER PRIMARY KEY,
  min_lon REAL,
  max_lon REAL,
  min_lat REAL,
  max_lat REAL
);
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


class VectorPackageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="pseudos-pack-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        self.root.mkdir()

    def test_import_zip_publishes_flat_package_to_catalog(self) -> None:
        archive = self._archive(self._files())

        row = import_zip(self.root, archive)

        self.assertEqual(row["region_code"], REGION)
        self.assertEqual(row["package_version"], "2026.10")
        self.assertEqual(row["tile_count"], 2)
        self.assertGreater(row["size_bytes"], 0)
        installed = list_installed(self.root)
        self.assertEqual([item["region_code"] for item in installed], [REGION])
        self.assertTrue((self.root / REGION / "tiles/0/0/0.mvt").is_file())

    def test_import_zip_accepts_single_root_directory(self) -> None:
        files = {
            f"{REGION}/{name}": data
            for name, data in self._files().items()
        }

        row = import_zip(self.root, self._archive(files))

        self.assertEqual(row["region_code"], REGION)
        self.assertTrue((self.root / REGION / "search.json").is_file())

    def test_path_traversal_rejects_zip_and_preserves_existing_package(
        self,
    ) -> None:
        import_zip(self.root, self._archive(self._files(version="old")))
        escaped = self.root.parent / "escaped.mvt"
        hostile = self._files(version="new")
        hostile["../escaped.mvt"] = b"not-a-real-tile"

        with self.assertRaises(VectorPackageError):
            import_zip(self.root, self._archive(hostile))

        self.assertFalse(escaped.exists())
        self.assertEqual(
            list_installed(self.root)[0]["package_version"],
            "old",
        )

    def test_invalid_replacement_keeps_existing_package(self) -> None:
        import_zip(self.root, self._archive(self._files(version="old")))
        broken = self._files(version="new")
        broken["search.json"] = b"{not-json"

        with self.assertRaises(VectorPackageError):
            import_zip(self.root, self._archive(broken))

        self.assertEqual(
            list_installed(self.root)[0]["package_version"],
            "old",
        )

    def test_missing_manifest_is_rejected(self) -> None:
        files = self._files()
        files.pop("manifest.json")

        with self.assertRaisesRegex(VectorPackageError, "manifest"):
            import_zip(self.root, self._archive(files))

    def test_missing_search_index_is_rejected(self) -> None:
        files = self._files()
        files.pop("search.json")

        with self.assertRaisesRegex(VectorPackageError, "search.json"):
            import_zip(self.root, self._archive(files))

    def test_import_zip_accepts_search_sqlite_index(self) -> None:
        row = import_zip(self.root, self._archive(self._sqlite_files()))

        self.assertEqual(row["region_code"], REGION)
        installed = self.root / REGION
        self.assertTrue((installed / "search.sqlite").is_file())
        self.assertFalse((installed / "search.json").exists())

    def test_import_zip_accepts_explicit_json_search_format(self) -> None:
        files = self._files()
        manifest = json.loads(files["manifest.json"])
        manifest["search_format"] = "json"
        files["manifest.json"] = json.dumps(manifest).encode()

        row = import_zip(self.root, self._archive(files))

        self.assertEqual(row["region_code"], REGION)
        self.assertTrue((self.root / REGION / "search.json").is_file())

    def test_import_zip_accepts_sqlite_with_legacy_json_mirror(self) -> None:
        import_zip(
            self.root,
            self._archive(self._sqlite_files(include_json=True)),
        )

        installed = self.root / REGION
        self.assertTrue((installed / "search.sqlite").is_file())
        self.assertTrue((installed / "search.json").is_file())

    def test_import_zip_keeps_capabilities_and_terrain_tiles(self) -> None:
        files = self._files()
        manifest = json.loads(files["manifest.json"])
        manifest.update({
            "style_profiles": ["default", "outdoors", "hiking", "cycling", "subway"],
            "vector_layers": [
                "base", "hiking_routes", "cycling_routes", "transit",
            ],
            "terrain": {
                "enabled": True,
                "format": "float32",
                "tile_path": (
                    "/v1/packages/PACK-TEST/terrain/"
                    "{z}/{x}/{y}.dem"
                ),
                "min_zoom": 8,
                "max_zoom": 14,
            },
        })
        files["manifest.json"] = json.dumps(manifest).encode()
        files["terrain/8/2/1.dem"] = b"terrain"

        row = import_zip(self.root, self._archive(files))

        self.assertEqual(row["style_profiles"], [
            "default", "outdoors", "hiking", "cycling", "subway",
        ])
        self.assertEqual(row["vector_layers"], [
            "base", "hiking_routes", "cycling_routes", "transit",
        ])
        self.assertTrue((self.root / REGION / "terrain/8/2/1.dem").is_file())

    def test_corrupt_search_sqlite_keeps_existing_package(self) -> None:
        import_zip(self.root, self._archive(self._files(version="old")))
        broken = self._sqlite_files(
            version="new",
            database=b"not-a-sqlite-database",
        )

        with self.assertRaisesRegex(VectorPackageError, "search.sqlite"):
            import_zip(self.root, self._archive(broken))

        self.assertEqual(
            list_installed(self.root)[0]["package_version"],
            "old",
        )

    def test_fake_fts_table_is_rejected(self) -> None:
        files = self._sqlite_files(
            database=self._raw_database(FAKE_SEARCH_SCHEMA_SQL),
        )

        with self.assertRaisesRegex(VectorPackageError, "FTS5"):
            import_zip(self.root, self._archive(files))

    def test_search_sqlite_entry_count_mismatch_is_rejected(self) -> None:
        files = self._sqlite_files(entry_count=2)

        with self.assertRaisesRegex(VectorPackageError, "entry_count"):
            import_zip(self.root, self._archive(files))

    def test_search_sqlite_region_mismatch_is_rejected(self) -> None:
        files = self._sqlite_files(region="OTHER")

        with self.assertRaisesRegex(VectorPackageError, "区域"):
            import_zip(self.root, self._archive(files))

    def test_package_without_mvt_tiles_is_rejected(self) -> None:
        files = self._files()
        files = {
            name: data
            for name, data in files.items()
            if not name.endswith(".mvt")
        }

        with self.assertRaisesRegex(VectorPackageError, "mvt|瓦片"):
            import_zip(self.root, self._archive(files))

    def test_expected_region_mismatch_is_rejected(self) -> None:
        with self.assertRaisesRegex(VectorPackageError, "区域"):
            import_zip(
                self.root,
                self._archive(self._files()),
                expected_region="OTHER",
            )

    def test_duplicate_member_path_is_rejected(self) -> None:
        archive = self._archive(self._files())
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(archive, "a") as bundle:
                bundle.writestr("manifest.json", json.dumps({
                    "format": "mvt",
                    "region_code": REGION,
                    "region_name": "重复",
                    "package_version": "duplicate",
                    "style_profile": "default-light",
                    "min_zoom": 0,
                    "max_zoom": 14,
                    "bbox": [-1, -1, 1, 1],
                }))

        with self.assertRaisesRegex(VectorPackageError, "重复"):
            import_zip(self.root, archive)

    def test_unsupported_file_type_is_rejected(self) -> None:
        files = self._files()
        files["payload.exe"] = b"MZ"

        with self.assertRaisesRegex(VectorPackageError, "不允许"):
            import_zip(self.root, self._archive(files))

    def test_delete_moves_package_out_of_catalog(self) -> None:
        import_zip(self.root, self._archive(self._files()))

        self.assertTrue(delete_installed(self.root, REGION))

        self.assertEqual(list_installed(self.root), [])
        self.assertFalse((self.root / REGION).exists())
        self.assertEqual(
            len(list(self.root.glob(f".trash-{REGION}-*"))),
            1,
        )

    def test_invalid_region_delete_is_rejected(self) -> None:
        with self.assertRaisesRegex(VectorPackageError, "区域"):
            delete_installed(self.root, "../outside")

    def _files(
        self,
        *,
        version: str = "2026.10",
    ) -> dict[str, bytes]:
        manifest = {
            "format": "mvt",
            "region_code": REGION,
            "region_name": "测试区域",
            "package_version": version,
            "style_profile": "default-light",
            "min_zoom": 0,
            "max_zoom": 14,
            "bbox": [-1, -1, 1, 1],
            "attribution": "Map data © OpenStreetMap and Organic Maps",
        }
        return {
            "manifest.json": json.dumps(manifest).encode(),
            "search.json": json.dumps({"places": []}).encode(),
            "tiles/0/0/0.mvt": b"tile-zero",
            "tiles/1/0/0.mvt": b"tile-one",
        }

    def _sqlite_files(
        self,
        *,
        version: str = "2026.10",
        entry_count: int = 1,
        region: str = REGION,
        include_json: bool = False,
        database: bytes | None = None,
    ) -> dict[str, bytes]:
        files = self._files(version=version)
        if not include_json:
            files.pop("search.json")
        data = database
        if data is None:
            data = self._search_database(
                version=version,
                entry_count=entry_count,
                region=region,
            )
        files["search.sqlite"] = data
        manifest = json.loads(files["manifest.json"])
        manifest["search_format"] = "sqlite-fts5"
        manifest["search_entries"] = 1
        manifest["search_bytes"] = len(data)
        files["manifest.json"] = json.dumps(manifest).encode()
        return files

    def _search_database(
        self,
        *,
        version: str = "2026.10",
        entry_count: int = 1,
        region: str = REGION,
    ) -> bytes:
        connection = sqlite3.connect(":memory:")
        try:
            connection.executescript(SEARCH_SCHEMA_SQL)
            connection.execute(
                "INSERT INTO places("
                "id, name, address, aliases, category, lon, lat, layer,"
                " source_class, rank"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "place-1",
                    "Luxembourg",
                    "1 Rue de la Loge",
                    "[]",
                    "place",
                    6.13,
                    49.61,
                    "place",
                    "place",
                    0,
                ),
            )
            connection.execute(
                "INSERT INTO places_fts("
                "rowid, name, address, aliases_text"
                ") VALUES (1, ?, ?, ?)",
                ("Luxembourg", "1 Rue de la Loge", ""),
            )
            connection.execute(
                "INSERT INTO places_rtree("
                "rowid, min_lon, max_lon, min_lat, max_lat"
                ") VALUES (1, 6.13, 6.13, 49.61, 49.61)",
            )
            meta = {
                "format": "pseudos-search-fts5",
                "schema_version": "1",
                "region_code": region,
                "package_version": version,
                "index_version": "test-index",
                "entry_count": str(entry_count),
            }
            connection.executemany(
                "INSERT INTO meta(key, value) VALUES (?, ?)",
                meta.items(),
            )
            connection.commit()
            return connection.serialize()
        finally:
            connection.close()

    def _raw_database(self, schema: str) -> bytes:
        connection = sqlite3.connect(":memory:")
        try:
            connection.executescript(schema)
            return connection.serialize()
        finally:
            connection.close()

    def _archive(self, files: dict[str, bytes]) -> Path:
        target = Path(self.temporary.name) / f"{id(files)}.zip"
        with zipfile.ZipFile(target, "w") as bundle:
            for name, data in files.items():
                bundle.writestr(name, data)
        return target


if __name__ == "__main__":
    unittest.main()
