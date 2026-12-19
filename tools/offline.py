"""从工作树运行，部署机也可以直接执行分发的 luduo.pyz。"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "services/map-manager"))

from luduo_sync.cli import main

if __name__ == "__main__":
    raise SystemExit(main(ROOT))
