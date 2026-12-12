#!/usr/bin/env python3
"""StopLoss offline eval (fusion-code#449): fit + calibrate + compare vs
naive baselines on a held-out split.

Protocol (from the issue's acceptance criteria):
 1. Deterministic split by task name (held-out tasks never touch fitting).
 2. Fit logistic weights on the train split.
 3. Calibrate threshold PRECISION-FIRST on the train split: the smallest
    threshold maximizing recall subject to precision == 1.0; if no
    threshold achieves perfect precision, take the one with max precision
    (ties -> max recall) and say so loudly — the live gate (false-abort=0)
    cannot pass without perfect precision.
 4. Report precision/recall + estimated GPU-seconds reclaimed and
    false-abort cost on the HELD-OUT split for the scorer and all 6
    baselines.

Usage:
  python3 stoploss_eval.py samples.jsonl [--holdout-frac 0.4]
      [--weights weights.json] [--report eval-report.json]
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stoploss_lib import BASELINES, FEATURE_NAMES, fit_weights, score  # noqa: E402

THRESHOLD = [0.5]


def stable_split(samples: list[dict], holdout_frac: float) -> tuple[list, list]:
    # Split by task hash so the same task never straddles both splits.
    train, holdout = [], []
    for sample in samples:
        digest = sum(ord(c) for c in sample["task"]) % 100
        (holdout if digest < holdout_frac * 100 else train).append(sample)
    return train, holdout


def precision_recall(samples: list[dict], predict) -> tuple[float, float]:
    tp = fp = fn = 0
    for sample in samples:
        pred = predict(sample)
        if pred and sample["label"] == 1:
            tp += 1
        elif pred and sample["label"] == 0:
            fp += 1
        elif not pred and sample["label"] == 1:
            fn += 1
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    return precision, recall


def cost_metrics(samples: list[dict], predict) -> tuple[float, float, int]:
    # reclaimed = wall time of correctly aborted positives (proxy for the
    # (cap - abort_time) sum — abort time is not reconstructable offline);
    # false_cost = wall time of wrongly aborted resolved runs.
    reclaimed = sum(s["wall_s"] for s in samples if predict(s) and s["label"] == 1)
    false_cost = sum(s["wall_s"] for s in samples if predict(s) and s["label"] == 0)
    aborts = sum(1 for s in samples if predict(s))
    return reclaimed, false_cost, aborts


def main() -> None:
    argv = sys.argv[1:]
    if not argv or "-h" in argv or "--help" in argv:
        print(__doc__)
        sys.exit(1)
    samples_path = Path(argv[0])
    holdout_frac = 0.4
    if "--holdout-frac" in argv:
        holdout_frac = float(argv[argv.index("--holdout-frac") + 1])
    weights_out = Path("weights.json")
    if "--weights" in argv:
        weights_out = Path(argv[argv.index("--weights") + 1])
    report_out = Path("eval-report.json")
    if "--report" in argv:
        report_out = Path(argv[argv.index("--report") + 1])

    samples = [json.loads(line) for line in samples_path.read_text().split("\n") if line.strip()]
    positives = sum(1 for s in samples if s["label"] == 1)
    if positives == 0:
        print("[eval] no positive samples (no capped-unresolved trials) — cannot calibrate")
        sys.exit(1)
    train, holdout = stable_split(samples, holdout_frac)
    if not train or not holdout:
        print(f"[eval] degenerate split (train={len(train)}, holdout={len(holdout)}) — more data needed")
        sys.exit(1)

    weights = fit_weights(train)

    # Calibrate threshold precision-first on the train split: smallest
    # threshold maximizing (precision, recall) lexicographically.
    train_positives = sum(1 for s in train if s["label"] == 1)
    if train_positives == 0:
        print("[eval] train split has no positive samples — widen the data or lower --holdout-frac")
        sys.exit(1)
    best = (0.0, 0.0, 0.5)  # (precision, recall, threshold)
    for step in range(1, 100):
        threshold = step / 100
        precision, recall = precision_recall(
            train, lambda s, t=threshold: score(s["features"], weights) >= t
        )
        if (precision, recall) > (best[0], best[1]):
            best = (precision, recall, threshold)
    THRESHOLD[0] = best[2]
    weights_out.write_text(json.dumps({**weights, "threshold": THRESHOLD[0]}, indent=4) + "\n")
    perfect = best[0] >= 1.0
    print(f"[eval] threshold={best[2]:.2f} precision={best[0]:.2f} recall={best[1]:.2f} "
          f"(train split, {'perfect' if perfect else 'IMPERFECT — live false-abort=0 gate will fail'})")

    def scorer(sample):
        return score(sample["features"], weights) >= THRESHOLD[0]

    predictors = {name: (lambda s, p=policy: p(s["features"])) for name, policy in BASELINES.items()}
    predictors["stoploss"] = scorer

    rows = {}
    metrics = {}
    for name, predict in predictors.items():
        rows[name] = cost_metrics(holdout, predict)
        metrics[name] = precision_recall(holdout, predict)

    print(f"\n[eval] held-out ({len(holdout)} samples, "
          f"{sum(1 for s in holdout if s['label'])} positive):")
    print(f"{'policy':20s} {'precision':>9s} {'recall':>7s} {'reclaim_s':>9s} {'false_cost_s':>12s} {'aborts':>6s}")
    for name, (reclaimed, false_cost, aborts) in rows.items():
        precision, recall = metrics[name]
        print(f"{name:20s} {precision:9.2f} {recall:7.2f} {reclaimed:9.0f} {false_cost:12.0f} {aborts:6d}")

    report_out.write_text(json.dumps({
        "threshold": THRESHOLD[0],
        "train_perfect_precision": perfect,
        "weights_file": str(weights_out),
        "heldout": {
            name: {"reclaimed_s": reclaimed, "false_cost_s": false_cost, "aborts": aborts}
            for name, (reclaimed, false_cost, aborts) in rows.items()
        },
        "feature_names": FEATURE_NAMES,
    }, indent=4) + "\n")
    print(f"[eval] report -> {report_out}")


if __name__ == "__main__":
    main()
