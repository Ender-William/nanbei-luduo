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


def main():
    state = Path(os.getenv("MAP_STATE_ROOT", ".runtime/state")).resolve()
    packages = Path(os.getenv("MAP_DATA_ROOT", ".runtime/mapdata")).resolve()
    token = os.getenv("MAP_ADMIN_TOKEN", "")
    if not token.strip():
        raise SystemExit("需要 MAP_ADMIN_TOKEN")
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
