"""Prove architecture-gates red capability on isolated synthetic fixtures.

No repository source is seeded, no credential file is created or read, no git command
is run by the G6/G7 doubles, and no model/network call is made. G4 and G5 are WARN-only
by contract, so their required red transition is PASS/INFO -> WARN rather than FAIL.

Usage:
  python3 experiments/architecture-gates/seed_violations.py \
    --out worklog/evidence/architecture-gates/red-results.json
"""
from __future__ import annotations

import argparse
import datetime as dt
import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("architecture_gates", HERE.with_name("gates.py"))
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("cannot load gates.py")
gates = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gates
SPEC.loader.exec_module(gates)


def put(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def context(root: Path) -> Any:
    return gates.Context(root=root.resolve(), red_mode=True)


def titles(result: Any) -> list[str]:
    return [f"{f.id}:{f.status}:{f.title}" for f in result.findings]


def isolated_case(
    check_id: str,
    mutation: str,
    check: Callable[[Any], Any],
    setup: Callable[[Path], None],
    mutate: Callable[[Path], None],
    expected_to: str,
    configure: Callable[[Any], Any] | None = None,
    validate: Callable[[Any, Any], str | None] | None = None,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix=f"onto-arch-red-{check_id.lower()}-") as tmp:
        root = Path(tmp)
        setup(root)
        configure = configure or (lambda c: c)
        before = check(configure(context(root)))
        mutate(root)
        after = check(configure(context(root)))
    problem = validate(before, after) if validate else None
    flipped = before.status != after.status and after.status == expected_to and problem is None
    detail: dict[str, Any] = {
        "beforeFindings": titles(before),
        "afterFindings": titles(after),
        "semantics": "WARN-only gate detects debt without becoming a REQUIRED failure" if expected_to == gates.WARN_S else "blocking gate detects the seeded violation",
    }
    if problem:
        detail["validation"] = problem
    return {
        "mutation": mutation,
        "from": before.status,
        "to": after.status,
        "expectedTo": expected_to,
        "flipped": flipped,
        "detail": detail,
    }


# --------------------------------------------------------------------- G1
def g1_setup(root: Path) -> None:
    put(root, "src/engine.ts", "export const realEngine = true;\n")
    put(root, "docs/modules/core/contract.md", "# core — contract\n")


def g1_mutate(root: Path) -> None:
    put(root, "src/example.py", '"""Replace: the template\'s stand-in package module."""\n\ndef one_function(value):\n    return value\n')


# --------------------------------------------------------------------- G2
def g2_setup(root: Path) -> None:
    baseline = HERE.with_name("policy-baseline.json").read_text(encoding="utf-8")
    put(root, "experiments/architecture-gates/policy-baseline.json", baseline)
    put(root, "src/pipeline/orchestrator.ts", """export const DEFAULT_POLICY = {
  provider: "magpie-anthropic",
  model: "zcode/GLM-5.4",
  cacheTtlMs: 120 * 60_000,
  idleLeadMs: 15 * 60_000,
  hotPass2SafetyMarginMs: 3 * 60_000,
  pass3SafetyMarginMs: 2 * 60_000,
  idleFloorTokens: 60_000,
  pressureTokens: 160_000,
  activeRetainTokens: 28_000,
  idleRetainTokens: 10_000,
  coldSummarizer: { provider: "magpie", model: "GLM-5.3-Flash" },
  coldWakeTimeoutMs: 45_000,
  maxInstincts: 25,
  maxCheckpointTokens: 10_000,
  maxPinTokens: 300,
  maxTotalPinTokens: 1_000,
  maxPass3OutputTokens: 800,
};
""")
    put(root, "src/jev/scan.ts", """export const JEV_HARD_MAX_QUESTIONS = 128;
export const JEV_HARD_STATE_TOKEN_BUDGET = 32_000;
export const JEV_DEFAULT_TIMEOUT_MS = 30_000;
export const WINDOW_OVERLAP_CARDS = 2;
""")
    put(root, "src/jev/heuristic.ts", """export function extractPinText(
  card: unknown,
  maxPinTokens = 300,
): { text: string } | undefined {
  return undefined;
}
""")
    put(root, "src/jev/scanner.ts", """export class JevScanner {
  private readonly config: {
    maxPinTokens: number;
    maxTotalPinTokens: number;
    pinProbabilityThreshold: number;
  };
  constructor(options: any = {}) {
    this.config = {
      maxPinTokens: options.maxPinTokens ?? 300,
      maxTotalPinTokens: options.maxTotalPinTokens ?? 1_000,
      pinProbabilityThreshold: options.pinProbabilityThreshold ?? 0.85,
    };
  }
}
""")
    put(root, "src/pipeline/replay.ts", """const policyOverrides = {
  model: options.primaryModelName,
  coldSummarizer: { provider: "magpie", model: options.coldModelName },
};
""")


def g2_mutate(root: Path) -> None:
    path = root / "src/pipeline/orchestrator.ts"
    text = path.read_text(encoding="utf-8")
    assert "maxCheckpointTokens: 10_000" in text
    path.write_text(text.replace("maxCheckpointTokens: 10_000", "maxCheckpointTokens: 13_000"), encoding="utf-8")


# --------------------------------------------------------------------- G3
def g3_setup(root: Path) -> None:
    # The live tokens.ts comment names the package without being an import. Both that
    # shape and commented-out import syntax must stay out of the seam signals.
    put(root, "src/tokens.ts", """/**
 * Fixed-density heuristic token estimator matching `@deepseek-ai/dsh-token-meter/src/estimate.ts`.
 */
// from "@deepseek-ai/dsh"
// require('@deepseek-ai/dsh-token-meter')
/* import("@deepseek-ai/dsh") */
export const CHARS_PER_TOKEN = 4;
""")
    put(root, "docs/architecture.md", "# Architecture\nThe DSH Cordis plugin seam is in scope.\n")
    put(root, "package.json", '{"name":"synthetic","dependencies":{}}\n')


def g3_validate(before: Any, _after: Any) -> str | None:
    leaked = before.metrics.get("seamCodeSignals") or before.metrics.get("replayParserReferencesOnly")
    if leaked:
        return f"comment-only DSH text counted as a code signal: {leaked}"
    ignored = before.metrics.get("ignoredCommentMentions") or []
    if not any("tokens.ts" in item and "dsh-token-meter" in item for item in ignored):
        return f"tokens.ts comment mention was not recorded as ignored: {ignored}"
    return None


def g3_mutate(root: Path) -> None:
    # Deliberately partial: a dependency/class signal alone must flip the absent
    # NOT_IMPLEMENTED seam to FAIL, never to PASS.
    put(root, "src/dsh-plugin.ts", 'import type { CompactionEngine } from "cordis";\nexport class DshCompactionEngine {}\n')


# --------------------------------------------------------------------- G4
def g4_setup(root: Path) -> None:
    put(root, "src/index.ts", 'export { estimateTextTokens } from "./tokens.js";\n')
    put(root, "src/tokens.ts", "export function estimateTextTokens(text: string): number { return text.length; }\n")
    put(root, "docs/modules/core/contract.md", "# core\n## Public surface\n`estimateTextTokens`\n## Side effects\nNone.\n")
    put(root, "package.json", json.dumps({"name": "synthetic", "exports": {".": "./dist/index.js"}, "files": ["dist"]}))


def g4_mutate(root: Path) -> None:
    put(root, "src/index.ts", 'export * from "./replay.js";\n')
    put(root, "src/replay.ts", "export function runOfflineReplay() {}\nexport function internalBenchHelper() {}\n")
    put(root, "package.json", '{"name":"synthetic","main":"dist/index.js"}\n')


# --------------------------------------------------------------------- G5
def g5_setup(root: Path) -> None:
    put(root, "src/orchestrator.ts", "export function compact(): boolean { return true; }\n")


def g5_mutate(root: Path) -> None:
    put(root, "src/orchestrator.ts", "\n".join(f"export const value{i} = {i};" for i in range(gates.LINES_WARN + 1)) + "\n")


# --------------------------------------------------------------------- G6
SAFE_GITIGNORE = ".env.doc-verify\n.env\n.env.*\n*.pem\n*.key\nworklog/evidence/\ndist/\n"
SEEDED_SECRET = "SEEDED_SYNTHETIC_NOT_A_CREDENTIAL_123"


def g6_setup(root: Path) -> None:
    put(root, ".gitignore", SAFE_GITIGNORE)
    put(root, "src/config.ts", 'export const apiKey = process.env["API_KEY"];\n')


def g6_mutate(root: Path) -> None:
    # Concatenate so this source file does not itself contain apiKey = "<literal>".
    # The live secret scan reads the harness; an f-string template would false-fail G6.
    put(root, "src/config.ts", "export const apiKey = " + repr(SEEDED_SECRET) + ";\n")


def g6_context(ctx: Any) -> Any:
    # A read-only test double: no git subprocess and no credential path.
    ctx.git_tracked_and_untracked = lambda: ["src/config.ts"]
    ctx.git = lambda *args: (0, "", "")
    return ctx


# --------------------------------------------------------------------- G7
def g7_setup(root: Path) -> None:
    put(root, ".gitignore", "dist/\nworklog/evidence/\n")
    put(root, "package.json", '{"name":"synthetic","dependencies":{"deepclause-sdk":"0.0.89"}}\n')
    put(root, "package-lock.json", "{}\n")
    put(root, "uv.lock", "version = 1\n")


def clean_git_state(_ctx: Any) -> dict[str, Any]:
    return {
        "headSha": "a" * 40, "branch": "main", "unbornBranch": False,
        "remotes": ["origin https://example.invalid/repo.git (fetch)"],
        "trackedFiles": 4, "untrackedFiles": 0, "modifiedTrackedFiles": 0,
        "untrackedSample": [],
    }


def unborn_git_state(_ctx: Any) -> dict[str, Any]:
    return {
        "headSha": None, "branch": "main", "unbornBranch": True,
        "remotes": [], "trackedFiles": 0, "untrackedFiles": 4,
        "modifiedTrackedFiles": 0, "untrackedSample": ["src/engine.ts"],
    }


def g7_case() -> dict[str, Any]:
    original = gates.git_state
    try:
        with tempfile.TemporaryDirectory(prefix="onto-arch-red-g7-") as tmp:
            root = Path(tmp)
            g7_setup(root)
            gates.git_state = clean_git_state
            before = gates.check_reproducibility(context(root))
            gates.git_state = unborn_git_state
            after = gates.check_reproducibility(context(root))
    finally:
        gates.git_state = original
    flipped = before.status == gates.PASS and after.status == gates.FAIL
    return {
        "mutation": "replace a clean committed git-state observation with an unborn, wholly untracked repository",
        "from": before.status, "to": after.status, "expectedTo": gates.FAIL,
        "flipped": flipped,
        "detail": {"beforeFindings": titles(before), "afterFindings": titles(after), "gitCommandsExecuted": 0},
    }


def g8_case() -> dict[str, Any]:
    good = gates.aggregate_red_capability({"GX": {"flipped": True, "mutation": "synthetic control", "from": "PASS", "to": "FAIL"}})
    bad = gates.aggregate_red_capability({"GX": {"flipped": False, "mutation": "synthetic non-flip", "from": "PASS", "to": "PASS"}})
    return {
        "mutation": "seed a non-flipping red-capability record into the G8 aggregator itself",
        "from": good.status, "to": bad.status, "expectedTo": gates.FAIL,
        "flipped": good.status == gates.PASS and bad.status == gates.FAIL,
        "detail": {"beforeFindings": titles(good), "afterFindings": titles(bad)},
    }


def run() -> dict[str, Any]:
    checks: dict[str, dict[str, Any]] = {}
    cases = (
        ("G1", lambda: isolated_case("G1", "add a template stand-in core module beside a real TypeScript engine", gates.check_placeholder_contract_docs, g1_setup, g1_mutate, gates.FAIL)),
        ("G2", lambda: isolated_case("G2", "drift maxCheckpointTokens from the exact 6_000 design/default value to 7_000", gates.check_design_policy_drift, g2_setup, g2_mutate, gates.FAIL)),
        ("G3", lambda: isolated_case("G3", "add only a Cordis import/class while leaving the live transaction obligations absent; comments must remain non-signals", gates.check_dsh_plugin_seam, g3_setup, g3_mutate, gates.FAIL, validate=g3_validate)),
        ("G4", lambda: isolated_case("G4", "replace the explicit export with wildcard replay leakage and remove the package exports map", gates.check_public_api_hygiene, g4_setup, g4_mutate, gates.WARN_S)),
        ("G5", lambda: isolated_case("G5", f"grow orchestrator.ts beyond {gates.LINES_WARN} lines", gates.check_module_size_complexity, g5_setup, g5_mutate, gates.WARN_S)),
        ("G6", lambda: isolated_case("G6", "place an obviously synthetic credential-shaped literal in a trackable source file", gates.check_secret_session_literals, g6_setup, g6_mutate, gates.FAIL, g6_context)),
        ("G7", g7_case),
        ("G8", g8_case),
    )
    for check_id, case in cases:
        try:
            checks[check_id] = case()
        except Exception as exc:
            checks[check_id] = {
                "mutation": "harness execution", "from": "ERROR", "to": "ERROR",
                "expectedTo": "non-ERROR", "flipped": False,
                "detail": f"{type(exc).__name__}: {exc}",
            }
    # The redaction itself is part of G6's proof: the seeded value must not leak
    # into any serialized finding or metric.
    harness_hits = gates._scan_text(HERE.read_text(encoding="utf-8")) + gates._scan_text(
        HERE.with_name("gates.py").read_text(encoding="utf-8")
    )
    if harness_hits:
        checks["G6"]["flipped"] = False
        checks["G6"]["detail"] = {"harnessSelfMatch": [hit[0] for hit in harness_hits]}
    if "SEEDED_SECRET" in globals() and SEEDED_SECRET in json.dumps(checks):
        checks["G6"]["flipped"] = False
        checks["G6"]["detail"] = {"redactionFailure": "synthetic secret appeared in serialized evidence"}
    return {
        "schemaVersion": 1,
        "generatedAt": dt.datetime.now(tz=dt.timezone.utc).isoformat(timespec="seconds"),
        "syntheticOnly": True,
        "liveModelCalls": 0,
        "gitMutations": False,
        "checks": checks,
        "passed": all(v.get("flipped") for v in checks.values()),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, help="write the red-results JSON here")
    args = parser.parse_args(argv)
    report = run()
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(encoded, encoding="utf-8")
    for check_id, info in sorted(report["checks"].items()):
        print(f"{check_id}: {info['from']} -> {info['to']} (expected {info['expectedTo']}): {'PROVEN' if info['flipped'] else 'NOT PROVEN'}")
    print(f"red capability: {'PASS' if report['passed'] else 'FAIL'}; zero live model calls; synthetic fixtures only")
    if args.out:
        print(f"wrote {args.out}")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
