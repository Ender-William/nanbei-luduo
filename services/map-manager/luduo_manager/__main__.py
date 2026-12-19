"""Single management process, with a persistent download queue and update checks."""
import logging
import os
import threading
from pathlib import Path

from filelock import FileLock, Timeout
from waitress import serve

from . import create_app
from .mapdata.lifecycle import check_due_updates
from .mapdata.scheduler import start_pending_pulls

TICK_SECONDS = 5


def schedule(app, stop):
    while not stop.is_set():
        try:
            start_pending_pulls(app)
            with app.extensions["db_session_factory"]() as session:
                check_due_updates(session, app.config["MAP_DATA_PACKAGE_ROOT"])
                session.commit()
        except Exception:
            app.logger.exception("地图更新调度失败")
        stop.wait(TICK_SECONDS)


def admin_token(env):
    token = env.get("MAP_ADMIN_TOKEN", "")
    file = env.get("MAP_ADMIN_TOKEN_FILE", "")
    if file and token:
        raise SystemExit("MAP_ADMIN_TOKEN 和 MAP_ADMIN_TOKEN_FILE 只设置其中一个")
    if file:
        try:
            token = Path(file).read_text("utf-8-sig").rstrip("\r\n")
        except (OSError, UnicodeError):
            raise SystemExit("无法读取 MAP_ADMIN_TOKEN_FILE") from None
    if not token.strip():
        raise SystemExit("需要 MAP_ADMIN_TOKEN 或 MAP_ADMIN_TOKEN_FILE")
    return token


def main():
    state = Path(os.getenv("MAP_STATE_ROOT", ".runtime/state")).resolve()
    packages = Path(os.getenv("MAP_DATA_ROOT", ".runtime/mapdata")).resolve()
    token = admin_token(os.environ)
    packages.mkdir(parents=True, exist_ok=True)
    stop = threading.Event()
    try:
        with FileLock(packages / ".manager.lock", timeout=0):
            app = create_app(state, packages, token)
            thread = threading.Thread(target=schedule, args=(app, stop), daemon=True)
            thread.start()
            try:
                serve(app, host=os.getenv("MAP_MANAGER_HOST", "127.0.0.1"),
                      port=int(os.getenv("MAP_MANAGER_PORT", "8082")))
            finally:
                stop.set()
                thread.join(TICK_SECONDS)
    except Timeout:
        raise SystemExit("已有地图更新进程正在管理此地图目录") from None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    main()
