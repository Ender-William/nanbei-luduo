"""Publish immutable revisions with one atomic pointer while readers hold SQLite files."""
import json
import re
import shutil
import threading
import uuid
from pathlib import Path

PUBLICATION_LOCK = threading.RLock()
POINTER = ".active.json"
REVISION_ID = re.compile(r"^[0-9a-f]{32}$")


def state(anchor: Path) -> dict:
    pointer = anchor / POINTER
    if not pointer.is_file():
        return {"current": None, "history": [], "versions": []}
    return json.loads(pointer.read_text("utf-8"))


def directory(anchor: Path, key: str | None) -> Path:
    if key is None:
        return anchor
    if not REVISION_ID.fullmatch(key):
        raise ValueError("区域版本指针无效")
    return anchor.parent / ".revisions" / key / anchor.name


def current(anchor: Path) -> Path:
    active = state(anchor)
    if active.get("deleted"):
        raise ValueError("区域包已移除")
    return directory(anchor, active["current"])


def write_state(anchor: Path, active: dict) -> None:
    tmp = anchor / (POINTER + "-" + uuid.uuid4().hex)
    try:
        tmp.write_text(json.dumps(active, ensure_ascii=False), encoding="utf-8")
        tmp.replace(anchor / POINTER)
    finally:
        tmp.unlink(missing_ok=True)


def publish(staging: Path, anchor: Path, version: str) -> Path:
    if not anchor.exists():
        staging.rename(anchor)
        return anchor
    active = state(anchor)
    previous = directory(anchor, active["current"])
    previous_version = json.loads((previous / "manifest.json").read_text("utf-8"))["package_version"]
    versions = set(active["versions"]) | {previous_version}
    if version in versions:
        raise ValueError("同一区域的新内容需要使用新的 package_version")
    key = uuid.uuid4().hex
    target = directory(anchor, key)
    target.parent.mkdir(parents=True)
    staging.rename(target)
    try:
        history = [] if active.get("deleted") else [*active["history"], active["current"]]
        write_state(anchor, {"current": key, "history": history, "versions": sorted(versions | {version})})
    except OSError:
        shutil.rmtree(target.parent)
        raise
    return target


def rollback(anchor: Path) -> bool:
    active = state(anchor)
    if active.get("deleted") or not active["history"]:
        return False
    archive = anchor.parent / f".rollback-{anchor.name}-{uuid.uuid4().hex}"
    archive.mkdir()
    write_state(archive, active)
    active["current"] = active["history"].pop()
    write_state(anchor, active)
    return True
