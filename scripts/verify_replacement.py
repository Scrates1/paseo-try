"""Focused replacement protocol gate. No manifest-controlled producer inputs."""
import shutil
from pathlib import Path

import spec_guard as guard

ROOT = Path(__file__).resolve().parents[1]
SPEC = "specs/Replacement.tla"
CONFIG = "specs/Replacement.cfg"
MUTATIONS = {
    "Prepare": "PreparationInert",
    "Writer": "WriterCanFinish",
    "Read": "RecoveryMatchesDisk",
    "Pause": "PauseDurable",
    "Retire": "RetiredNeverRestarts",
}


def verify_trace(binary: str) -> None:
    producer = guard.resolve_contained_file(ROOT, "tests/replacement-trace.ts", "replacement trace")
    trace, _, _, scratch = guard.run_trace_producer_with_temp(
        ["node", "--experimental-strip-types", str(producer)], "replacement", ROOT, 30
    )
    try:
        expected = guard.parse_spec_next_actions(ROOT / SPEC)
        rows, actions, _ = guard.parse_trace_file(trace, set(guard.parse_spec_variables(ROOT / SPEC)))
        if set(actions) != expected or len(expected) != 8:
            raise guard.SpecGuardError(f"replacement actions differ: {set(actions) ^ expected}")
        rc, output, report = guard.run_everystate_cmd(
            [binary, "conform", "-json", "-config", CONFIG, "-trace", str(trace), SPEC], ROOT, 30
        )
        if (rc or report.get("status") != "conforms" or report.get("ignored") != 0
                or report.get("matched") != rows or report.get("candidates", 0) < 1):
            raise guard.SpecGuardError(f"replacement trace mismatch: {output}")
        print(f"Replacement conforms, actions={len(expected)}, transitions={len(actions)}, ignored=0")
    finally:
        shutil.rmtree(scratch)


def main() -> None:
    binary = guard.require_everystate()
    for mode, config in [("safety", CONFIG), ("liveness", "specs/ReplacementLiveness.cfg")]:
        print(guard.verify_clean_entry(binary, ROOT, {
            "spec": SPEC, "config": config, "mode": mode, "minDistinctStates": 22,
        }, 30))
    for name, prop in MUTATIONS.items():
        print(guard.verify_mutation_entry(binary, ROOT, {
            "spec": SPEC, "config": f"specs/ReplacementBroken{name}.cfg",
            "expectedExitCode": 12, "expectedStatus": "invariant", "expectedProperty": prop,
        }, 30))
    verify_trace(binary)


if __name__ == "__main__":
    main()
