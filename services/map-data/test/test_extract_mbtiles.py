"""构建期 MBTiles 提取器的重试与原子激活契约。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import extract_mbtiles  # noqa: E402


class RenameRetryTest(unittest.TestCase):
    def test_retries_transient_permission_error(self) -> None:
        calls: list[Path] = []

        def flaky_rename(_self: Path, target: Path) -> None:
            calls.append(target)
            if len(calls) < 3:
                raise PermissionError("temporarily locked")

        with (
            mock.patch.object(Path, "rename", flaky_rename),
            mock.patch.object(extract_mbtiles.time, "sleep") as sleep,
        ):
            extract_mbtiles.rename_with_retry(Path("a"), Path("b"))

        self.assertEqual(len(calls), 3)
        self.assertEqual(sleep.call_count, 2)

    def test_gives_up_after_bounded_attempts(self) -> None:
        with (
            mock.patch.object(
                Path,
                "rename",
                side_effect=PermissionError("still locked"),
            ),
            mock.patch.object(extract_mbtiles.time, "sleep"),
            self.assertRaises(PermissionError),
        ):
            extract_mbtiles.rename_with_retry(
                Path("a"),
                Path("b"),
                attempts=3,
            )


class CapabilityManifestTest(unittest.TestCase):
    def test_build_capabilities_supports_map_modes_without_terrain(self) -> None:
        capabilities = extract_mbtiles.build_capabilities(
            style_profile="default-light",
            style_profiles="default,outdoors,hiking,cycling,subway",
            vector_layers="base,hiking_routes,cycling_routes,transit",
        )

        self.assertEqual(
            capabilities["style_profiles"],
            ["default", "outdoors", "hiking", "cycling", "subway"],
        )
        self.assertEqual(
            capabilities["vector_layers"],
            ["base", "hiking_routes", "cycling_routes", "transit"],
        )
        self.assertEqual(capabilities["terrain"], {"enabled": False})

    def test_build_capabilities_validates_terrain_contract(self) -> None:
        capabilities = extract_mbtiles.build_capabilities(
            style_profile="default-light",
            style_profiles=None,
            vector_layers=None,
            terrain_format="float32",
            terrain_path="/v1/packages/demo/terrain/{z}/{x}/{y}.dem",
            terrain_min_zoom=8,
            terrain_max_zoom=14,
        )

        self.assertEqual(
            capabilities["style_profiles"],
            ["default", "vehicle", "outdoors"],
        )
        self.assertEqual(capabilities["vector_layers"], ["base"])
        self.assertEqual(
            capabilities["terrain"],
            {
                "enabled": True,
                "format": "float32",
                "tile_path": "/v1/packages/demo/terrain/{z}/{x}/{y}.dem",
                "min_zoom": 8,
                "max_zoom": 14,
            },
        )

        with self.assertRaises(ValueError):
            extract_mbtiles.build_capabilities(
                style_profile="default-light",
                style_profiles=None,
                vector_layers=None,
                terrain_format="float32",
                terrain_path=None,
                terrain_min_zoom=8,
                terrain_max_zoom=14,
            )


if __name__ == "__main__":
    unittest.main()
