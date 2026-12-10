#!/usr/bin/env python3
"""Test actual MR1H and MR1F modules against independent mocked GPIO inputs.

Both board variants, both callback registration orders, and independent
compile-time disable switches are covered. No controller hardware is opened.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import shlex
import subprocess
import tempfile


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cc", default=os.environ.get("CC", "cc"))
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    tests = root / "tools" / "tests"
    compiler = [part.strip('"') for part in shlex.split(args.cc, posix=os.name != "nt")]
    with tempfile.TemporaryDirectory(prefix="mr1-home-test-") as temporary:
        for board, board_flags in (
            ("production", []),
            ("servo-axis-lab", ["-DMR1_SERVO_AXIS_LAB=1"]),
        ):
            for mode, mode_flags in (
                ("enabled", []),
                ("home-disabled", ["-DMR1_HOME_DIAGNOSTICS_ENABLE=0"]),
                ("alarm-disabled", ["-DMR1_ALARM_DIAGNOSTICS_ENABLE=0"]),
                ("both-disabled", ["-DMR1_HOME_DIAGNOSTICS_ENABLE=0",
                                   "-DMR1_ALARM_DIAGNOSTICS_ENABLE=0"]),
            ):
                name = f"{board}-{mode}"
                executable = Path(temporary) / (name + (".exe" if os.name == "nt" else ""))
                # Reuse the existing HAL-only stub. It includes the real MR1
                # configuration and board map; no GPIO mapping is substituted.
                subprocess.run(compiler + ["-std=c11", "-Wall", "-Wextra", "-Werror"]
                               + board_flags + mode_flags
                               + ["-I", str(tests / "mr1_alarm"),
                                  str(tests / "mr1_home" / "test_mr1_home.c"),
                                  str(root / "Src" / "mr1_home.c"),
                                  str(root / "Src" / "mr1_alarm.c"),
                                  "-o", str(executable)], check=True)
                for callbacks in ("standalone", "chain", "alarm-first", "home-first"):
                    subprocess.run([str(executable), callbacks], check=True)
                print(f"PASS: MR1H {name}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
