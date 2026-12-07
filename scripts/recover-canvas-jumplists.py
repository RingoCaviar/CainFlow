"""Preview historical Canvas test Jump Lists. Use --apply to move matches to backup."""

import argparse
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.services.canvas_jumplists import recover_canvas_jumplists


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--source", type=Path, help="CustomDestinations or its renamed backup")
    args = parser.parse_args()
    result = recover_canvas_jumplists(args.apply, args.source)
    if result["backup"]:
        print("Backup:", result["backup"])
    print("Scanned={scanned} Matched={matched} Moved={moved} Errors={errors}".format(**result))
    return int(bool(result["errors"]))


if __name__ == "__main__":
    raise SystemExit(main())
