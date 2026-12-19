"""在发布机上将已缓存的原料转换为显示资源。不会联网。"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "services/map-manager"))

from luduo_manager.mapdata.display_update import prepare
from luduo_sync.store import Store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--pin")
    args = parser.parse_args()
    try:
        result = prepare(Store(args.cache), ROOT / "services/map-data", args.out.resolve(), pin=args.pin)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
