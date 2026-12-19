"""跨平台非阻塞写锁，进程终止后由操作系统自动释放。"""
import os
from contextlib import contextmanager
from pathlib import Path

from .store import DataError, linked

if os.name == "nt":
    import msvcrt
else:
    import fcntl


@contextmanager
def writer_lock(root: Path):
    if linked(root):
        raise DataError("锁目录不允许指向外部")
    root.mkdir(parents=True, exist_ok=True)
    marker = root / ".data-write.lock"
    if linked(marker):
        raise DataError("锁文件不允许指向外部")
    with marker.open("a+b") as handle:
        handle.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise DataError("已有同步或部署进程在写入该目录") from exc
        yield
