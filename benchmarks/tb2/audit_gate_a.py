#!/usr/bin/env python3
import argparse
import json
import logging
import sys
from collections import Counter
from pathlib import Path

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("audit_gate_a")

# shim (cmd, target) pairs proven to flip outcome in the 2026-12-23 live smoke
VALIDATED_SHIMS = {("tar", "adaptive-rejection-sampler")}
MIN_TRIALS = 2


def load_jsonl(path):
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def contract_verdict(contract, specs_by_contract):
    trials = set(contract.get("trials") or [])
    reasons = []
    gate1 = len(trials) >= MIN_TRIALS
    if not gate1:
        reasons.append(f"only {len(trials)} distinct trial(s), need >= {MIN_TRIALS}")

    kind = contract.get("kind")
    specs = specs_by_contract.get(contract.get("contract_id"), [])
    if not specs:
        return False, reasons + ["no synthesized spec pairs this contract"]
    if kind == "retry-loop":
        shims = {(s.get("shim_cmd"), s.get("target_task")) for s in specs
                 if s.get("mutation") == "fault-shim"}
        if not shims:
            return False, reasons + ["spec is not a fault-shim materialization"]
        if not (shims & VALIDATED_SHIMS):
            return False, reasons + [
                f"shim(s) {sorted(shims)} not validated by smoke (first call fails, retry succeeds)"
            ]
        return gate1, reasons
    # recurring-test / no-verify-before-end: practice = run verifier, observe
    # failure, repair. Practicable iff a spec materialized the task with its
    # verifier intact (synthesize_tasks asserts byte-identity).
    target = specs[0].get("target_task")
    if not target:
        return False, reasons + ["spec has no target task"]
    return gate1, reasons


def main():
    ap = argparse.ArgumentParser(description="Gate A contract quality audit")
    ap.add_argument("--contracts", required=True)
    ap.add_argument("--specs", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    contracts = load_jsonl(args.contracts)
    specs = load_jsonl(args.specs)
    log.info("loaded %d contracts, %d specs", len(contracts), len(specs))

    specs_by_contract = {}
    for s in specs:
        specs_by_contract.setdefault(s.get("contract_id"), []).append(s)

    rows = []
    for c in contracts:
        ok, reasons = contract_verdict(c, specs_by_contract)
        rows.append({
            "contract_id": c.get("contract_id"),
            "kind": c.get("kind"),
            "task": c.get("task"),
            "distinct_trials": len(set(c.get("trials") or [])),
            "specs": len(specs_by_contract.get(c.get("contract_id"), [])),
            "valid": ok,
            "reasons": reasons,
        })

    by_kind_valid = Counter(r["kind"] for r in rows if r["valid"])
    by_kind_total = Counter(r["kind"] for r in rows)
    summary = {
        "total_contracts": len(rows),
        "valid": sum(1 for r in rows if r["valid"]),
        "by_kind_total": dict(by_kind_total),
        "by_kind_valid": dict(by_kind_valid),
        "kill_line": 10,
        "killed": sum(1 for r in rows if r["valid"]) < 10,
    }
    log.info("gate A summary: %s", json.dumps(summary))

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "gate-a-audit.json", "w") as f:
        json.dump({"summary": summary, "rows": rows}, f, indent=2)

    lines = [
        "# Gate A contract audit (2026-12-23)",
        "",
        f"- total contracts: {summary['total_contracts']}",
        f"- valid (>= {MIN_TRIALS} distinct trials + practicable in synthesized env): "
        f"{summary['valid']}",
        f"- by kind total: {summary['by_kind_total']}",
        f"- by kind valid: {summary['by_kind_valid']}",
        f"- kill line: < 10 valid -> line killed; verdict: "
        f"{'KILLED' if summary['killed'] else 'PASSED'}",
        "",
        "Dropped contracts:",
        "",
    ]
    for r in rows:
        if not r["valid"]:
            lines.append(
                f"- `{r['contract_id'][:90]}` ({r['kind']}, {r['distinct_trials']} trials): "
                + "; ".join(r["reasons"])
            )
    with open(out / "gate-a-audit.md", "w") as f:
        f.write("\n".join(lines) + "\n")
    log.info("wrote %s and %s", out / "gate-a-audit.json", out / "gate-a-audit.md")


if __name__ == "__main__":
    sys.exit(main())
