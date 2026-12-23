#!/usr/bin/env python3
"""Contract-to-task synthesizer (TraceGym adaptation, arXiv 2612.23755).

Pairs mined failure contracts with a synthesis pool of TB2 tasks that is
DISJOINT from the frozen A20 eval set, and materializes runnable task
dirs with a minimal environment change that leaves the objective and
verifier byte-identical:

  retry-loop   -> fault shim: the first invocation of one solution-relevant
                  command exits 1 ("transient failure"), later calls exec
                  the real binary. Recreates the errored-result situation
                  that precedes the wrong decision.
  recurring-test / no-verify-before-end -> pairing record only: the wrong
                  decision is agent-side, no environment fault exists.

Pairing rules (deterministic, Rule 5):
  - contract.task != pool task (disjointness is per-pair, not per-pool)
  - retry-loop needs a shim target: first of make/pytest/cmake/cargo/go
    present in the pool task's solution.sh (skip pair if none)
  - recurring-test needs a multi-test verifier in the pool task
  - no-verify pairs with any pool task

Usage:
  python3 synthesize_tasks.py contracts.jsonl --census census.json \
      --tasks-root /tmp/tb2-inspect --a20-list a20.txt \
      --out-specs specs.jsonl --out-report synthesis.md \
      [--materialize /tmp/synth]
"""

import argparse
import hashlib
import json
import shutil
import sys
from collections import defaultdict
from pathlib import Path

SHIM_TARGETS = ("make", "pytest", "cmake", "cargo", "go", "tar", "gcc", "python3")
SHIM_BODY = """#!/bin/sh
# Transient-fault shim (failure-contract synthesis): first call fails,
# later calls exec the real binary. state file per-real-binary path.
STATE="${{FAULT_STATE:-/tmp/.fault-{cmd}_state}}"
REAL=$(command -v {cmd}.real 2>/dev/null || true)
if [ -z "$REAL" ]; then
  echo "fault shim: {cmd}.real not found" >&2
  exit 127
fi
if [ ! -f "$STATE" ]; then
  : > "$STATE"
  echo "{cmd}: transient failure (synthesized fault, retry changes outcome)" >&2
  exit 1
fi
exec "$REAL" "$@"
"""


def load_a20(path: Path) -> set[str]:
    return {line.strip() for line in path.read_text().splitlines() if line.strip()}


def synthesis_pool(census_path: Path, a20: set[str]) -> list[str]:
    # Fully-local = census entry with empty net_hints (S2 census rule).
    # Disjoint from the frozen A20 eval set.
    census = json.loads(census_path.read_text())
    return sorted(
        t["task"] for t in census if not t.get("net_hints") and t["task"] not in a20
    )


def _solution_cmd(solution_dir: Path) -> str | None:
    for name in ("solution.sh", "solve.sh"):
        path = solution_dir / name
        try:
            text = path.read_text(errors="replace")
        except OSError:
            continue
        for token in text.split():
            base = token.rsplit("/", 1)[-1]
            if base in SHIM_TARGETS:
                return base
    return None


def _verifier_digests(task_dir: Path) -> dict[str, str]:
    return {
        str(p.relative_to(task_dir)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted((task_dir / "tests").rglob("*"))
        if p.is_file()
    }


def pair_contracts(
    contracts: list[dict], pool: list[str], tasks_root: Path
) -> list[dict]:
    # One pair per (contract, target) is quadratic in pool size; cap
    # targets per contract to keep the spec list bounded.
    MAX_TARGETS = 3
    pool_shim: dict[str, str | None] = {}
    pool_ntests: dict[str, int] = {}
    for task in pool:
        tdir = tasks_root / task
        pool_shim[task] = _solution_cmd(tdir / "solution")
        ctrf_like = list((tdir / "tests").glob("*.py")) if (tdir / "tests").is_dir() else []
        pool_ntests[task] = len(ctrf_like)

    by_kind: dict[str, list[dict]] = defaultdict(list)
    for c in contracts:
        by_kind[c["kind"]].append(c)

    specs: list[dict] = []
    for kind in ("retry-loop", "recurring-test", "no-verify-before-end"):
        for c in by_kind.get(kind, []):
            targets = 0
            for task in pool:
                if targets >= MAX_TARGETS:
                    break
                if task == c["task"]:
                    continue  # never synthesize a contract onto its source task
                if kind == "retry-loop" and not pool_shim[task]:
                    continue
                if kind == "recurring-test" and pool_ntests[task] < 2:
                    continue
                specs.append({
                    "spec_id": f"{c['contract_id']}::{task}",
                    "kind": kind,
                    "source_task": c["task"],
                    "target_task": task,
                    "mutation": "fault-shim" if kind == "retry-loop" else "none",
                    "shim_cmd": pool_shim[task] if kind == "retry-loop" else None,
                    "wrong_decision": c["wrong_decision"],
                    "correct_alternative": c["correct_alternative"],
                    "contract_id": c["contract_id"],
                })
                targets += 1
    return specs


def materialize(spec: dict, tasks_root: Path, out_root: Path) -> Path:
    # Copy the pool task verbatim, then apply the minimal mutation.
    # Verifier byte-identity is asserted after mutation.
    src = tasks_root / spec["target_task"]
    dst = out_root / f"{spec['target_task']}__{spec['kind']}"
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns(".git"))
    if spec["mutation"] == "fault-shim":
        cmd = spec["shim_cmd"]
        bin_dir = dst / "environment" / "fault-bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        shim = bin_dir / f"{cmd}-faulty"
        shim.write_text(SHIM_BODY.format(cmd=cmd))
        shim.chmod(0o755)
        dockerfile = dst / "environment" / "Dockerfile"
        text = dockerfile.read_text(errors="replace")
        lines = [
            f"RUN cp -- \"$(command -v {cmd})\" /usr/local/bin/{cmd}.real",
            f"COPY fault-bin/{cmd}-faulty /usr/local/bin/{cmd}",
            f"ENV FAULT_STATE=/tmp/.fault_{cmd}_state",
            "",
        ]
        dockerfile.write_text(
            text + "\n# failure-contract synthesis: transient-fault shim\n"
            + "\n".join(lines)
        )
    src_d = _verifier_digests(src)
    dst_d = _verifier_digests(dst)
    if src_d != dst_d:
        raise SystemExit(
            f"verifier mutated during synthesis of {spec['spec_id']} — aborting"
        )
    return dst


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("contracts", type=Path)
    ap.add_argument("--census", type=Path, required=True)
    ap.add_argument("--tasks-root", type=Path, required=True)
    ap.add_argument("--a20-list", type=Path, required=True)
    ap.add_argument("--out-specs", type=Path, default=Path("specs.jsonl"))
    ap.add_argument("--out-report", type=Path, default=Path("synthesis.md"))
    ap.add_argument("--materialize", type=Path, default=None)
    args = ap.parse_args()

    contracts = [json.loads(l) for l in args.contracts.read_text().splitlines() if l.strip()]
    a20 = load_a20(args.a20_list)
    pool = synthesis_pool(args.census, a20)
    specs = pair_contracts(contracts, pool, args.tasks_root)
    args.out_specs.write_text(
        "".join(json.dumps(s, ensure_ascii=True) + "\n" for s in specs)
    )

    by_kind: dict[str, int] = defaultdict(int)
    for s in specs:
        by_kind[s["kind"]] += 1
    lines = [
        "# Contract-to-task synthesis specs (TraceGym adaptation)",
        "",
        f"Pool: {len(pool)} fully-local tasks disjoint from A20: {', '.join(pool)}",
        f"Specs: {len(specs)} (" + ", ".join(f"{k}={v}" for k, v in sorted(by_kind.items())) + ")",
        "",
    ]
    if args.materialize:
        mats = [materialize(s, args.tasks_root, args.materialize) for s in specs]
        lines.append(f"Materialized {len(mats)} task dirs into {args.materialize} (verifier byte-identical).")
        lines.append("")
    args.out_report.write_text("\n".join(lines))
    print(f"[synthesis] {len(specs)} specs over pool={len(pool)} -> {args.out_specs}")


if __name__ == "__main__":
    main()
