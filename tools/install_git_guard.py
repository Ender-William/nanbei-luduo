"""仅在当前普通克隆安装提交防护。保留已有钩子和自定义 hooksPath。"""
from __future__ import annotations

import os
import shlex
import subprocess
import sys
from pathlib import Path

AUDIT = Path(__file__).with_name("audit_repository.py")
END = b"LUDUO_LOCAL_GIT_GUARD"


def _destination() -> Path:
    configured = subprocess.run(["git", "config", "--get", "core.hooksPath"], stdout=subprocess.DEVNULL)
    if configured.returncode != 1:
        raise ValueError("已有自定义钩子路径，请在原有钩子中调用 audit_repository.py --index --data-only")
    result = subprocess.check_output(
        ["git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
        encoding="utf8",
    )
    root, git, common = (Path(line).resolve() for line in result.splitlines())
    if git != common or git != root / ".git":
        raise ValueError("仅支持普通本地克隆，不能写入共享工作树的钩子目录")
    folder = git / "hooks"
    if folder.is_symlink() or folder.resolve() != folder:
        raise ValueError("不写入重定向的钩子目录")
    folder.mkdir(exist_ok=True)
    return folder / "pre-commit"


def _script() -> bytes:
    # 本地固定一份审计程序，不执行切换分支后工作树中的脚本。
    source = AUDIT.read_bytes().replace(b"\r\n", b"\n").rstrip() + b"\n"
    if END in source.splitlines():
        raise ValueError("审计脚本包含不支持的分隔符")
    python = shlex.quote(Path(sys.executable).as_posix()).encode("utf8")
    command = b"exec " + python + b" -I -S - --index --data-only <<'" + END + b"'\n"
    return b"#!/bin/sh\n# Local Nanbei Luduo Git data guard\n" + command + source + END + b"\n"


def install() -> Path:
    path = _destination()
    contents = _script()
    if path.is_symlink():
        raise ValueError("原有 pre-commit 链接已保留")
    if path.exists():
        if path.is_file() and path.read_bytes() == contents and os.access(path, os.X_OK):
            return path
        raise ValueError("原有 pre-commit 已保留，请把数据边界检查合并到已有流程")
    with path.open("xb") as stream:
        stream.write(contents)
    path.chmod(0o755)
    return path


if __name__ == "__main__":
    try:
        print(install())
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
