#!/usr/bin/env python3
"""Summary of `send-anim` journey runs: one row per case per run.

    send_report.py build/timeline-journey/<label>/<label>.jsonl [...]
"""
import json
import sys

COLUMNS = [
    ("case", "case", 8),
    ("lines", "lines", 5),
    ("arrivedMs", "arrive ms", 9),
    ("startErrorY", "start dy", 8),
    ("startErrorX", "start dx", 8),
    ("maxStepPt", "max step", 8),
    ("overshootPt", "overshoot", 9),
    ("settleMs", "settle ms", 9),
    ("blankFrames", "blank fr", 8),
    ("endGapPt", "end gap", 7),
    ("hitches", "hitches", 7),
    ("textScale", "scale", 5),
    ("composeBefore", "compose", 7),
    ("composeAfter", "→", 5),
]


def fmt(value, width):
    if value is None:
        return "-".rjust(width)
    if isinstance(value, float):
        value = f"{value:.1f}"
    return str(value).rjust(width)


for path in sys.argv[1:]:
    for line in open(path):
        run = json.loads(line)
        if run.get("scenario") != "send-anim":
            continue
        print(f"\n{path}: style={run.get('style')} load={run.get('load')}")
        if "error" in run:
            print("  error:", run["error"])
        for variant in run.get("runs", [{"variant": run.get("arrival"), "cases": run.get("cases", [])}]):
            print(f"\n  variant {variant['variant']}  (arrival/timing/ghost/composer animates)")
            print("  " + " ".join(title.rjust(width) for _, title, width in COLUMNS))
            for case in variant.get("cases", []):
                print("  " + " ".join(fmt(case.get(key), width) for key, _, width in COLUMNS))
