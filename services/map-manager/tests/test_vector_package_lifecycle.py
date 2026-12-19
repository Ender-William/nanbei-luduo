"""矢量区域包更新检查、用户时段与回滚契约。"""

from __future__ import annotations

import json
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from luduo_manager.db import Base
from luduo_manager.mapdata.lifecycle import (
    VectorLifecycleError,
    check_all_updates,
    check_due_updates,
    check_region_update,
    ignore_update,
    is_check_due,
    list_update_status,
    load_update_policy,
    rollback_installed,
    save_update_policy,
)
from luduo_manager.mapdata.packages import import_zip, list_installed
from luduo_manager.mapdata.pulls import save_package_source

REGION = "LIFE-TEST"
SOURCE_TEMPLATE = "https://maps.example.org/{region_code}/{version}.zip"
TZ = ZoneInfo("Asia/Shanghai")


class VectorPackageLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(
            prefix="pseudos-vector-life-"
        )
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "mapdata"
        self.root.mkdir()
        database = Path(self.temporary.name) / "life.sqlite"
        engine = create_engine(
            f"sqlite:///{database}",
            connect_args={"check_same_thread": False},
        )
        Base.metadata.create_all(engine)
        self.sessions = sessionmaker(bind=engine)
        self.addCleanup(engine.dispose)

    def test_update_policy_defaults_off_and_validates_fields(self) -> None:
        with self.sessions() as session:
            policy = load_update_policy(session)
            self.assertFalse(policy["check_enabled"])
            self.assertEqual(policy["check_interval_hours"], 24)
            self.assertEqual(policy["window_start"], "02:00")
            self.assertEqual(policy["window_end"], "05:00")
            self.assertEqual(policy["window_timezone"], "Asia/Shanghai")

            saved = save_update_policy(session, {
                "check_enabled": True,
                "check_interval_hours": 12,
                "window_start": "01:30",
                "window_end": "04:30",
                "window_timezone": "UTC",
            })
            self.assertTrue(saved["check_enabled"])
            for payload in (
                {"check_interval_hours": 0},
                {"window_start": "25:00"},
                {"window_end": "05:60"},
                {"window_timezone": "Bad/Zone"},
            ):
                with self.subTest(payload=payload):
                    with self.assertRaises(VectorLifecycleError):
                        save_update_policy(session, payload)

    def test_check_due_respects_disabled_interval_and_window(self) -> None:
        now = datetime(2026, 10, 20, 3, 0, tzinfo=TZ)
        self.assertFalse(is_check_due({
            "check_enabled": False,
            "check_interval_hours": 1,
            "window_start": "02:00",
            "window_end": "05:00",
            "window_timezone": "Asia/Shanghai",
        }, now))
        enabled = {
            "check_enabled": True,
            "check_interval_hours": 24,
            "window_start": "02:00",
            "window_end": "05:00",
            "window_timezone": "Asia/Shanghai",
        }
        self.assertTrue(is_check_due(enabled, now))
        self.assertFalse(is_check_due(enabled, datetime(
            2026, 10, 20, 12, 0, tzinfo=TZ,
        )))
        recent = enabled | {
            "last_run_at": (now - timedelta(hours=2)).isoformat(),
        }
        self.assertFalse(is_check_due(recent, now))
        old = enabled | {
            "last_run_at": (now - timedelta(hours=25)).isoformat(),
        }
        self.assertTrue(is_check_due(old, now))

    def test_region_check_baselines_then_detects_etag_change(self) -> None:
        import_zip(self.root, self._archive("2026.10"))
        with self.sessions() as session:
            save_package_source(session, {
                "enabled": True,
                "url_template": SOURCE_TEMPLATE,
                "default_version": "latest",
            })
            first = check_region_update(
                session,
                self.root,
                REGION,
                fetch_head=lambda _url: _head('"v1"', 100),
            )
            self.assertFalse(first["update_available"])
            second = check_region_update(
                session,
                self.root,
                REGION,
                fetch_head=lambda _url: _head('"v2"', 120),
            )
            self.assertTrue(second["update_available"])
            third = check_region_update(
                session,
                self.root,
                REGION,
                fetch_head=lambda _url: _head('"v2"', 120),
            )
            self.assertFalse(third["update_available"])
            status = list_update_status(session, self.root)
            self.assertEqual(status[0]["region_code"], REGION)
            self.assertFalse(status[0]["update_available"])

    def test_due_checks_run_only_once_within_interval(self) -> None:
        import_zip(self.root, self._archive("2026.10"))
        now = datetime(2026, 10, 20, 3, 0, tzinfo=TZ)
        with self.sessions() as session:
            save_package_source(session, {
                "enabled": True,
                "url_template": SOURCE_TEMPLATE,
                "default_version": "latest",
            })
            save_update_policy(session, {
                "check_enabled": True,
                "check_interval_hours": 1,
                "window_start": "02:00",
                "window_end": "05:00",
                "window_timezone": "Asia/Shanghai",
            })
            calls = []
            first = check_due_updates(
                session,
                self.root,
                now=now,
                fetch_head=lambda url: (
                    calls.append(url) or _head('"v1"', 100)
                ),
            )
            second = check_due_updates(
                session,
                self.root,
                now=now,
                fetch_head=lambda url: (
                    calls.append(url) or _head('"v2"', 120)
                ),
            )
            self.assertEqual(first["checked"], 1)
            self.assertEqual(second["checked"], 0)
            self.assertEqual(len(calls), 1)

    def test_manual_check_all_bypasses_policy_window(self) -> None:
        import_zip(self.root, self._archive("2026.10"))
        with self.sessions() as session:
            save_package_source(session, {
                "enabled": True,
                "url_template": SOURCE_TEMPLATE,
                "default_version": "latest",
            })
            result = check_all_updates(
                session,
                self.root,
                now=datetime(2026, 10, 20, 12, 0, tzinfo=TZ),
                fetch_head=lambda _url: _head('"manual"', 100),
            )
            self.assertEqual(result["checked"], 1)
            self.assertFalse(result["results"][0]["update_available"])

    def test_ignore_update_clears_current_prompt(self) -> None:
        import_zip(self.root, self._archive("2026.10"))
        with self.sessions() as session:
            save_package_source(session, {
                "enabled": True,
                "url_template": SOURCE_TEMPLATE,
                "default_version": "latest",
            })
            check_region_update(
                session, self.root, REGION,
                fetch_head=lambda _url: _head('"v1"', 100),
            )
            check_region_update(
                session, self.root, REGION,
                fetch_head=lambda _url: _head('"v2"', 120),
            )
            ignored = ignore_update(session, self.root, REGION)
            self.assertFalse(ignored["update_available"])
            status = list_update_status(session, self.root)[0]
            self.assertFalse(status["update_available"])

    def test_rollback_restores_previous_package_and_keeps_new_copy(self) -> None:
        import_zip(self.root, self._archive("old"))
        import_zip(self.root, self._archive("new"))
        self.assertEqual(
            list_installed(self.root)[0]["package_version"], "new",
        )
        result = rollback_installed(self.root, REGION)
        self.assertEqual(result["package_version"], "old")
        self.assertTrue(any(
            path.name.startswith(f".rollback-{REGION}-")
            for path in self.root.iterdir()
        ))
        with self.assertRaisesRegex(VectorLifecycleError, "备份"):
            rollback_installed(self.root, REGION)

    def _archive(self, version: str) -> Path:
        target = Path(self.temporary.name) / f"{version}.zip"
        manifest = {
            "format": "mvt",
            "region_code": REGION,
            "region_name": "生命周期测试",
            "package_version": version,
            "style_profile": "default-light",
            "min_zoom": 0,
            "max_zoom": 0,
            "bbox": [-1, -1, 1, 1],
        }
        with zipfile.ZipFile(target, "w") as bundle:
            bundle.writestr("manifest.json", json.dumps(manifest))
            bundle.writestr("search.json", '{"places": []}')
            bundle.writestr("tiles/0/0/0.mvt", b"vector")
        return target


def _head(etag: str, size: int) -> dict:
    return {
        "status": 200,
        "etag": etag,
        "last_modified": None,
        "content_length": size,
    }


if __name__ == "__main__":
    unittest.main()
