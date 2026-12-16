"""architecture-gates: executable architecture / config-drift debt checks for onto-compact.

Every check here is a *static or runtime-inspection* check over a fingerprinted snapshot of
the workspace. Nothing in this module calls an LLM, mutates git state, or opens a credential
file. Each check returns one of:

    PASS             the property holds on the snapshot (with evidence)
    FAIL             a REQUIRED property is broken (gates promotion)
    WARN             a non-blocking observation (maintainability / observability debt)
    NOT_IMPLEMENTED  a claimed seam has no implementation; never reported as PASS
    INFO             context only
    ERROR            the check itself could not run (always surfaced, never hidden)

Severity model
--------------
REQUIRED  a contract or architecture commitment that is broken or unverifiable.
          FAIL here gates promotion. (G1 placeholders, G2 undocumented drift + internal
          inconsistency, G3 DSH seam, G6 secrets, G7 git state, G8 red-capability)
WARN      maintainability signal; tracked, not gating. (G4 API hygiene, G5 module size,
          G6 session literals, G6 .gitignore breadth, G7 lock coverage / dist snapshot)

Ownership: this track owns only experiments/architecture-gates/** and the gitignored
worklog/evidence/architecture-gates/**. It edits nothing else.

Run:  python3 experiments/architecture-gates/gates.py [--root REPO] [--out-dir DIR]
                                                  [--checks g1,g2,...] [--red-results JSON]
Red harness: python3 experiments/architecture-gates/seed_violations.py --out red-results.json
"""
from __future__ import annotations

import argparse
import ast
import datetime as _dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote

GATES_VERSION = "1.1.1"

# --------------------------------------------------------------------------- #
# Protected paths: NEVER opened, regardless of gitignore state or arguments.   #
# --------------------------------------------------------------------------- #
PROTECTED_NAME_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^\.env(\..*)?$"),
    re.compile(r"^\.env\.doc-verify$"),
    re.compile(r"\.(pem|key|p12|pfx|keystore)$", re.I),
    re.compile(r"^id_(rsa|ed25519|ecdsa)$"),
    re.compile(r"^credentials\.yaml$", re.I),
)
PROTECTED_RESOLVED_PREFIXES: tuple[str, ...] = (
    "~/.config/onto-compact/envs/",
)

SKIP_DIR_NAMES = frozenset({
    "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache",
    ".doc-verify-cache", ".git", ".mypy_cache", ".ruff_cache",
})
TEXT_SUFFIXES = frozenset({
    ".ts", ".js", ".mjs", ".cjs", ".py", ".md", ".yaml", ".yml", ".json",
    ".toml", ".txt", ".sh", ".zsh", ".bak", ".cfg", ".ini", ".env", ".lock",
    ".map", ".d.ts", ".zshrc", ".conf",
})
TEXT_SUFFIX_PREFIXES = (".d.",)
BINARY_SUFFIXES = frozenset({".zstd", ".zst", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".woff", ".ttf"})

REQUIRED = "REQUIRED"
WARN = "WARN"
INFO = "INFO"

PASS = "PASS"
FAIL = "FAIL"
WARN_S = "WARN"
NOT_IMPLEMENTED = "NOT_IMPLEMENTED"
INFO_S = "INFO"
ERROR = "ERROR"


# --------------------------------------------------------------------------- #
# Fingerprinting context                                                      #
# --------------------------------------------------------------------------- #
@dataclass
class FileFingerprint:
    path: str
    sha256: str
    bytes: int
    mtime_iso: str


@dataclass
class Context:
    root: Path
    manifest: dict[str, FileFingerprint] = field(default_factory=dict)
    protected_skipped: list[str] = field(default_factory=list)
    binary_skipped: list[str] = field(default_factory=list)
    git_reads: list[str] = field(default_factory=list)
    red_mode: bool = False  # True while running against seeded synthetic violations
    _bytes: dict[str, bytes] = field(default_factory=dict, repr=False)
    _mtimes: dict[str, float] = field(default_factory=dict, repr=False)

    # -- path helpers -------------------------------------------------------
    def resolve(self, rel: str | Path) -> Path:
        p = Path(rel)
        return p if p.is_absolute() else (self.root / p)

    def rel(self, path: Path) -> str:
        try:
            return path.resolve().relative_to(self.root.resolve()).as_posix()
        except ValueError:
            return str(path)

    def is_protected(self, path: Path) -> bool:
        name = path.name
        for pat in PROTECTED_NAME_PATTERNS:
            if pat.match(name):
                return True
        try:
            resolved = str(path.resolve())
        except OSError:
            return False
        return any(resolved.startswith(prefix) for prefix in PROTECTED_RESOLVED_PREFIXES)

    def fingerprint(self, path: Path) -> FileFingerprint | None:
        """Hash a file's bytes without interpreting them. Refuses protected paths."""
        if self.is_protected(path):
            self.protected_skipped.append(self.rel(path))
            return None
        key = self.rel(path)
        if key in self.manifest:
            return self.manifest[key]
        try:
            data = path.read_bytes()
            stat = path.stat()
        except (OSError, PermissionError):
            return None
        fp = FileFingerprint(
            path=key,
            sha256=hashlib.sha256(data).hexdigest(),
            bytes=len(data),
            mtime_iso=_dt.datetime.fromtimestamp(stat.st_mtime, tz=_dt.timezone.utc).isoformat(timespec="seconds"),
        )
        self.manifest[key] = fp
        self._bytes[key] = data
        self._mtimes[key] = stat.st_mtime
        return fp

    def read_text(self, rel: str | Path) -> str | None:
        path = self.resolve(rel)
        if self.is_protected(path):
            self.protected_skipped.append(self.rel(path))
            return None
        if not path.is_file():
            return None
        fp = self.fingerprint(path)
        if fp is None:
            return None
        # Decode exactly the bytes that were fingerprinted. Never re-read a moving
        # source file after its hash has entered the snapshot manifest.
        return self._bytes[self.rel(path)].decode("utf-8", errors="replace")

    def exists(self, rel: str | Path) -> bool:
        return self.resolve(rel).exists()

    def mtime(self, rel: str | Path) -> float | None:
        p = self.resolve(rel)
        if self.is_protected(p):
            return None
        key = self.rel(p)
        if key not in self._mtimes and self.fingerprint(p) is None:
            return None
        return self._mtimes.get(key)

    def walk(self, subdir: str = "", *, respect_gitignore: bool = False, text_only: bool = True) -> list[Path]:
        """Deterministic file walk. When respect_gitignore is True, only files git itself
        would consider tracked-or-trackable are returned (read-only `git ls-files`)."""
        base = self.resolve(subdir) if subdir else self.root
        if respect_gitignore:
            tracked = self.git_tracked_and_untracked()
            out = [self.resolve(p) for p in tracked]
            out = [p for p in out if base == self.root or base in p.parents or p == base]
            return sorted(
                p for p in out
                if p.is_file() and not self.is_protected(p) and (not text_only or _is_text_file(p))
            )
        results: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
            for fn in sorted(filenames):
                p = Path(dirpath) / fn
                if text_only and not _is_text_file(p):
                    continue
                if self.is_protected(p):
                    self.protected_skipped.append(self.rel(p))
                    continue
                results.append(p)
        return results

    # -- read-only git ------------------------------------------------------
    def git(self, *args: str) -> tuple[int, str, str] | None:
        """Run a whitelisted read-only git subcommand. Never mutates."""
        if not args or args[0] not in {"rev-parse", "status", "ls-files", "remote", "check-ignore", "log", "diff", "worktree", "stash", "cat-file"}:
            raise RuntimeError(f"git subcommand not whitelisted as read-only: {args}")
        self.git_reads.append(" ".join(args))
        if shutil.which("git") is None:
            return None
        try:
            proc = subprocess.run(["git", "-C", str(self.root), *args], capture_output=True, text=True, timeout=60)
        except (subprocess.TimeoutExpired, OSError):
            return None
        return proc.returncode, proc.stdout, proc.stderr

    def git_tracked_and_untracked(self) -> list[str]:
        """Files git would track on a commit of everything: tracked ∪ untracked-not-ignored.
        On an unborn branch this is simply the untracked set. Read-only."""
        out: set[str] = set()
        r = self.git("ls-files")
        if r and r[0] == 0:
            out |= {ln for ln in r[1].splitlines() if ln}
        r = self.git("ls-files", "--others", "--exclude-standard")
        if r and r[0] == 0:
            out |= {ln for ln in r[1].splitlines() if ln}
        return sorted(out)


def _is_text_file(p: Path) -> bool:
    if p.suffix in BINARY_SUFFIXES:
        return False
    if p.suffix in TEXT_SUFFIXES:
        return True
    if p.name.endswith(TEXT_SUFFIX_PREFIXES) or ".d." in p.name and p.suffix in {".ts", ".js"}:
        return True
    if p.suffix == "":
        return p.name in {"Makefile", "LICENSE", "AGENTS", ".gitignore", ".gitkeep", ".pre-commit-config.yaml", ".doc-verify.yaml"} or p.name.startswith(".")
    return False


def strip_ts_comments(text: str) -> str:
    """Blank TypeScript comments while preserving strings and line positions.

    Architecture signals must not treat a doc comment as an import or an exported
    declaration. This is deliberately a small lexer, not an eval/parser execution.
    """
    chars = list(text)
    out = list(text)
    i = 0
    quote: str | None = None
    while i < len(chars):
        ch = chars[i]
        if quote is not None:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in "\"'`":
            quote = ch
            i += 1
            continue
        if ch == "/" and i + 1 < len(chars) and chars[i + 1] == "/":
            out[i] = out[i + 1] = " "
            i += 2
            while i < len(chars) and chars[i] not in "\r\n":
                out[i] = " "
                i += 1
            continue
        if ch == "/" and i + 1 < len(chars) and chars[i + 1] == "*":
            out[i] = out[i + 1] = " "
            i += 2
            while i < len(chars):
                if chars[i] == "*" and i + 1 < len(chars) and chars[i + 1] == "/":
                    out[i] = out[i + 1] = " "
                    i += 2
                    break
                if chars[i] not in "\r\n":
                    out[i] = " "
                i += 1
            continue
        i += 1
    return "".join(out)


# --------------------------------------------------------------------------- #
# Result model                                                                #
# --------------------------------------------------------------------------- #
@dataclass
class Finding:
    id: str
    severity: str  # REQUIRED | WARN | INFO
    title: str
    status: str  # FAIL | WARN | PASS | INFO | NOT_IMPLEMENTED
    file: str | None = None
    line: int | None = None
    evidence: str | None = None
    expected: Any = None
    actual: Any = None
    owning_milestone: str | None = None
    recommendation: str | None = None


@dataclass
class CheckResult:
    id: str
    title: str
    severity: str
    status: str
    findings: list[Finding] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "severity": self.severity,
            "status": self.status,
            "findings": [f.__dict__ for f in self.findings],
            "metrics": self.metrics,
            "notes": self.notes,
        }


def _line_of(text: str, needle: str, start: int = 0) -> int | None:
    idx = text.find(needle, start)
    if idx < 0:
        return None
    return text.count("\n", 0, idx) + 1


def _worst(findings: list[Finding], default: str = PASS, required_only: bool = False) -> str:
    """Aggregate finding statuses into a check status. FAIL wins; then NOT_IMPLEMENTED; then WARN."""
    order = {ERROR: 5, FAIL: 4, NOT_IMPLEMENTED: 3, WARN_S: 2, INFO_S: 1, PASS: 0}
    sts = [f.status for f in findings if (not required_only or f.severity == REQUIRED)]
    if not sts:
        return default
    top = max(sts, key=lambda s: order[s])
    return top


# --------------------------------------------------------------------------- #
# G1 — placeholder contract docs / skeleton gates                             #
# --------------------------------------------------------------------------- #
PLACEHOLDER_MARKERS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("template stand-in module", re.compile(r"Replace:\s*the template's stand-in", re.I)),
    ("skeleton function `one_function`", re.compile(r"\bone_function\b")),
    ("replace-with-real-property instruction", re.compile(r"Replace with the witness of a real property", re.I)),
    ("unfilled <date> placeholder", re.compile(r"<date>")),
    ("skeleton rename instruction", re.compile(r"rename to the project's", re.I)),
    ("skeleton disclaimer 'this skeleton'", re.compile(r"this skeleton", re.I)),
    ("'worked minimum' skeleton note", re.compile(r"worked minimum", re.I)),
    ("'fresh bootstrap ... green by construction'", re.compile(r"green by\s+construction", re.I)),
    ("'Edit PACKAGES' skeleton instruction", re.compile(r"Edit PACKAGES, LAYER_OF", re.I)),
)
SKELETON_FILE_NAMES = ("example.py", "test_example.py")


def check_placeholder_contract_docs(ctx: Context) -> CheckResult:
    """A real engine exists (src/*.ts, docs/modules/core/*) yet template placeholders survive
    in src/, tests/, worklog/. REQUIRED: each survivor is a FAIL. Also detects a gate that is
    vacuous by construction (a layering gate pointed at a package that does not exist)."""
    res = CheckResult("G1", "Placeholder contract docs and skeleton gates", REQUIRED, PASS)
    real_engine = any(ctx.resolve("src").glob("*.ts")) and ctx.exists("docs/modules/core/contract.md")
    res.metrics["realEnginePresent"] = real_engine
    scanned = 0
    hits: list[tuple[str, int, str, str]] = []
    for sub in ("src", "tests", "docs", "worklog", "goals", "design", "tools", "eval"):
        if not ctx.exists(sub):
            continue
        for p in ctx.walk(sub):
            rel = ctx.rel(p)
            if "/dist/" in str(p) or "node_modules" in str(p) or rel.startswith("worklog/evidence/"):
                # Evidence contains historical session excerpts and this harness's
                # own seeded mutation titles; neither is a live core contract.
                continue
            scanned += 1
            text = ctx.read_text(p) or ""
            for label, pat in PLACEHOLDER_MARKERS:
                for m in pat.finditer(text):
                    hits.append((ctx.rel(p), text.count("\n", 0, m.start()) + 1, label, m.group(0)))
                    break
    res.metrics["filesScanned"] = scanned
    for rel, line, label, snippet in hits:
        res.findings.append(Finding(
            id=f"G1-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL,
            title=f"Placeholder survives alongside a real engine: {label}",
            file=rel, line=line, evidence=snippet,
            expected="No template placeholder text once docs/modules/core/* and src/*.ts are the real contract.",
            actual=f"'{snippet}' at {rel}:{line}",
            owning_milestone="M2 hygiene (either track; trivial, no design impact)",
            recommendation="Delete the placeholder or replace it with a real witness. If a gate file is kept, point it at the real package layout.",
        ))
    # Skeleton-named files that should not exist once the engine is real.
    for name in SKELETON_FILE_NAMES:
        for p in list(ctx.resolve("src").glob(name)) + list(ctx.resolve("tests").glob(name)):
            res.findings.append(Finding(
                id=f"G1-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL,
                title=f"Skeleton file still present: {name}",
                file=ctx.rel(p), expected="No template stand-in files.", actual=f"{ctx.rel(p)} exists ({ctx.fingerprint(p).bytes if ctx.fingerprint(p) else '?'} bytes)",
                owning_milestone="M2 hygiene",
                recommendation="Remove; port any still-useful assertion into a real spec.",
            ))
    # Property-id collision: a placeholder test claiming a P-id that properties.md assigns elsewhere.
    props = ctx.read_text("docs/modules/core/properties.md") or ""
    real_ids = set(re.findall(r"\*\*(P-core-\d+)\*\*", props))
    for p in ctx.resolve("tests").glob("*.py"):
        text = ctx.read_text(p) or ""
        for m in re.finditer(r"(P-core-\d+)", text):
            pid = m.group(1)
            if pid in real_ids and re.search(r"one_function|example", text):
                res.findings.append(Finding(
                    id=f"G1-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL,
                    title=f"Placeholder test claims property id {pid} that properties.md assigns to a different property",
                    file=ctx.rel(p), line=text.count("\n", 0, m.start()) + 1,
                    evidence=text[max(0, m.start() - 60): m.end() + 80].strip().replace("\n", " "),
                    expected=f"{pid} is cited only by the check that falsifies it (see verification.md).",
                    actual=f"tests/{p.name} cites {pid} for a template function.",
                    owning_milestone="M2 hygiene",
                    recommendation="Delete the placeholder test so the canon pairing gate cannot be satisfied by a stand-in.",
                ))
                break
    # Vacuous layering gate: PACKAGES points at a dir with no importable package, tables empty.
    tl = ctx.read_text("tests/test_layering.py")
    if tl:
        m = re.search(r'PACKAGES\s*=\s*\{[^}]*\}\s*\n', tl)
        pkg_dir = None
        if m:
            dm = re.search(r'ROOT\s*/\s*"([^"]+)"', m.group(0))
            pkg_dir = dm.group(1) if dm else None
        layer_empty = re.search(r"^LAYER_OF:\s*dict\[str,\s*str\]\s*=\s*\{\}", tl, re.M) is not None
        may_empty = re.search(r"^MAY_IMPORT:\s*dict\[str,\s*set\[str\]\]\s*=\s*\{\}", tl, re.M) is not None
        py_count = len(list(ctx.resolve(pkg_dir or "src").rglob("*.py"))) if pkg_dir else 0
        ts_count = len(list(ctx.resolve(pkg_dir or "src").rglob("*.ts"))) if pkg_dir else 0
        res.metrics["layeringGate"] = {"packageDir": pkg_dir, "pythonModules": py_count, "typescriptModules": ts_count, "LAYER_OF_empty": layer_empty, "MAY_IMPORT_empty": may_empty}
        if pkg_dir and py_count <= 1 and ts_count > 0 and layer_empty and may_empty:
            res.findings.append(Finding(
                id=f"G1-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL,
                title="Import-direction gate is vacuous: configured for a Python 'app' package that does not exist, blind to the TypeScript engine",
                file="tests/test_layering.py",
                evidence="PACKAGES = {\"app\": (ROOT / \"src\", None)}; LAYER_OF = {}; MAY_IMPORT = {}",
                expected="The gate sees every module of the real package and has a non-empty layer table.",
                actual=f"{pkg_dir}: {py_count} .py (the stand-in), {ts_count} .ts unseen by the gate. Green by construction; it cannot fail on any real import arrow.",
                owning_milestone="M2 hygiene",
                recommendation="Either retarget the gate at src/*.ts with a real layer table (projector/tokens <- checkpoint <- jev-scanner <- orchestrator <- replay), or delete it and record that import direction is unguarded.",
            ))
    res.status = _worst(res.findings, default=PASS, required_only=True)
    if res.status == PASS and res.findings:
        res.status = _worst(res.findings, default=PASS)
    return res


# --------------------------------------------------------------------------- #
# G2 — design-vs-default policy drift                                         #
# --------------------------------------------------------------------------- #
_SAFE_EXPR = re.compile(r"^[\d_\s*+/\-().]+$")


def _eval_literal(raw: str) -> Any:
    raw = raw.strip().rstrip(",").strip()
    if raw.startswith(('"', "'")):
        return raw[1:-1]
    if raw in ("true", "false"):
        return raw == "true"
    if raw == "null":
        return None
    if _SAFE_EXPR.match(raw):
        try:
            # only digits, underscores, arithmetic and parens reach eval
            return eval(raw.replace("_", ""), {"__builtins__": {}}, {})  # noqa: S307 - charset-restricted above
        except Exception:
            return raw
    return raw


def parse_ts_object_literal(text: str, start_pattern: str) -> tuple[dict[str, Any], int] | None:
    """Parse a flat/nested one-level `const X = { ... };` object literal into a dict.
    Returns (dict, line_of_start) or None. Comments are ignored, never executed."""
    text = strip_ts_comments(text)
    m = re.search(start_pattern, text)
    if not m:
        return None
    i = text.find("{", m.end() - 1)
    if i < 0:
        return None
    depth = 0
    j = i
    in_str: str | None = None
    while j < len(text):
        ch = text[j]
        if in_str:
            if ch == "\\":
                j += 2
                continue
            if ch == in_str:
                in_str = None
        elif ch in "\"'`":
            in_str = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                break
        j += 1
    body = text[i + 1:j]
    out: dict[str, Any] = {}
    # split top-level by commas outside braces/strings
    buf = ""
    d = 0
    in_str = None
    parts: list[str] = []
    for ch in body:
        if in_str:
            buf += ch
            if ch == in_str:
                in_str = None
            continue
        if ch in "\"'`":
            in_str = ch
            buf += ch
        elif ch == "{":
            d += 1
            buf += ch
        elif ch == "}":
            d -= 1
            buf += ch
        elif ch == "," and d == 0:
            parts.append(buf)
            buf = ""
        else:
            buf += ch
    if buf.strip():
        parts.append(buf)
    for part in parts:
        part = part.strip()
        if not part or part.startswith("//"):
            continue
        km = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$", part, re.S)
        if not km:
            continue
        key, val = km.group(1), km.group(2).strip()
        if val.startswith("{"):
            nested, _ = (parse_ts_object_literal("const __x = " + val + ";", r"const __x =") or ({}, 0))
            out[key] = nested
        else:
            out[key] = _eval_literal(val)
    return out, text.count("\n", 0, m.start()) + 1


def parse_scanner_defaults(text: str) -> dict[str, Any]:
    """`this.X = options.Y ?? <literal>;`, `X: options.Y ?? <literal>`, and `fn(a, X = <literal>)` defaults."""
    text = strip_ts_comments(text)
    out: dict[str, Any] = {}
    for m in re.finditer(r"this\.([A-Za-z_]\w*)\s*=\s*options\.[A-Za-z_]\w*\s*\?\?\s*([^;]+);", text):
        out[m.group(1)] = _eval_literal(m.group(2))
    for m in re.finditer(r"\b([A-Za-z_]\w*)\s*:\s*options\.[A-Za-z_]\w*\s*\?\?\s*([^,\n}]+)", text):
        out.setdefault(m.group(1), _eval_literal(m.group(2)))
    # Numeric defaults in function parameter lists, including multiline signatures.
    # A same-line '(' heuristic misses extractPinText(card, maxPinTokens = 240).
    for fm in re.finditer(r"\bfunction\s+[A-Za-z_]\w*\s*\(", text):
        open_paren = fm.end() - 1
        depth = 0
        quote: str | None = None
        close_paren: int | None = None
        j = open_paren
        while j < len(text):
            ch = text[j]
            if quote is not None:
                if ch == "\\":
                    j += 2
                    continue
                if ch == quote:
                    quote = None
            elif ch in "\"'`":
                quote = ch
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    close_paren = j
                    break
            j += 1
        if close_paren is None:
            continue
        params = text[open_paren + 1:close_paren]
        for m in re.finditer(r"\b([A-Za-z_]\w*)\s*=\s*(\d[\d_]*)(?=\s*(?:,|$))", params):
            out.setdefault(f"param:{m.group(1)}", _eval_literal(m.group(2)))
    for m in re.finditer(r"^export const ([A-Z_][A-Z0-9_]*)\s*=\s*([^;]+);", text, re.M):
        out[f"const:{m.group(1)}"] = _eval_literal(m.group(2))
    return out


def check_design_policy_drift(ctx: Context, baseline_path: str | None = None) -> CheckResult:
    """Compare design-committed policy numbers against the engine's DEFAULT_POLICY, the
    JevScanner's own defaults, and the replay bench's configured overrides. Distinguishes:
      - intentional configured overrides (bench layer) -> INFO
      - design `exact` matches / bounds satisfied with the same number -> PASS
      - design bound satisfied by a DIFFERENT number -> WARN (undocumented tightening)
      - design bound violated, or several code paths disagreeing on one concept -> FAIL
      - design `unstated` -> INFO (design should record the chosen default)
    The check does NOT assert the design number is correct; it asserts the two documents
    disagree without a record."""
    res = CheckResult("G2", "Design-vs-default policy drift", REQUIRED, PASS)
    baseline_file = baseline_path or "experiments/architecture-gates/policy-baseline.json"
    baseline = json.loads(ctx.read_text(baseline_file) or "{}")
    fields = baseline.get("fields", [])
    if not fields:
        res.status = ERROR
        res.notes.append(f"policy baseline missing/unreadable at {baseline_file}")
        return res

    orch_path = "src/pipeline/orchestrator.ts"
    jev_scan_path = "src/jev/scan.ts"
    jev_scanner_path = "src/jev/scanner.ts"
    jev_heuristic_path = "src/jev/heuristic.ts"
    replay_path = "src/pipeline/replay.ts"

    orch = ctx.read_text(orch_path) or ""
    jev_scan = ctx.read_text(jev_scan_path) or ""
    jev_scanner = ctx.read_text(jev_scanner_path) or ""
    jev_heuristic = ctx.read_text(jev_heuristic_path) or ""
    scan = "\n".join(part for part in (jev_scan, jev_scanner, jev_heuristic) if part)
    replay = ctx.read_text(replay_path) or ""
    policy, policy_line = parse_ts_object_literal(orch, r"export const DEFAULT_POLICY[^=]*=") or ({}, None)
    scanner_defaults = parse_scanner_defaults(scan)
    overrides, _ = parse_ts_object_literal(replay, r"const policyOverrides[^=]*=") or ({}, None)
    res.metrics["engineDefaultPolicy"] = policy
    res.metrics["engineDefaultPolicyLine"] = policy_line
    res.metrics["scannerDefaults"] = scanner_defaults
    res.metrics["replayConfiguredOverrides"] = overrides

    jev_files = (
        (jev_scan_path, jev_scan),
        (jev_scanner_path, jev_scanner),
        (jev_heuristic_path, jev_heuristic),
    )

    def locate_jev(symbol: str, default_path: str, prefer_export_const: bool = False) -> tuple[str, int | None]:
        if prefer_export_const:
            decl = f"export const {symbol}"
            for path, body in jev_files:
                ln = _line_of(body, decl)
                if ln is not None:
                    return path, ln
        for path, body in jev_files:
            ln = _line_of(body, symbol)
            if ln is not None:
                return path, ln
        return default_path, None

    # flatten override keys (dotted for nested)
    def flat(d: dict[str, Any], prefix: str = "") -> set[str]:
        keys: set[str] = set()
        for k, v in d.items():
            if isinstance(v, dict):
                keys |= flat(v, f"{prefix}{k}.")
            else:
                keys.add(f"{prefix}{k}")
        return keys
    override_keys = flat(overrides)

    def impl_value(f: dict[str, Any]) -> tuple[Any, str]:
        imp = f.get("impl", {})
        if "engineDefault" in imp:
            # A missing implementation value is a violation, not permission to
            # substitute the value recorded in this baseline.
            return policy.get(f["field"]), f"{orch_path} DEFAULT_POLICY"
        if "constant" in imp:
            const_path, _ = locate_jev(imp["constant"], jev_scan_path, prefer_export_const=True)
            return scanner_defaults.get(f"const:{imp['constant']}"), f"{const_path} {imp['constant']}"
        if "scannerDefault" in imp:
            sv = scanner_defaults.get(name, scanner_defaults.get(f"param:{name}"))
            return sv, f"{jev_scanner_path} option default"
        if "derived" in imp:
            return imp["derived"], "derived"
        return None, "?"

    n = 0
    for f in fields:
        name = f["field"]
        binding = f["binding"]
        design = f.get("design", {})
        value, where = impl_value(f)
        n += 1
        fid = f"G2-{n:02d}"

        # Derived surface-budget invariants
        if f.get("impl", {}).get("derived"):
            expr = f["impl"]["derived"]
            try:
                value = eval(expr, {"__builtins__": {}}, {**policy})  # noqa: S307 - expression comes from the baseline file we own
            except Exception:
                value = None
            limit, rel_op = design.get("value"), design.get("relation", "<=")
            ok = isinstance(value, (int, float)) and (value <= limit if rel_op == "<=" else value == limit)
            res.findings.append(Finding(
                id=fid, severity=REQUIRED, status=PASS if ok else FAIL,
                title=f"Derived invariant {expr} {rel_op} {limit}",
                file=orch_path, line=policy_line,
                expected=f"{expr} {rel_op} {limit}", actual=value,
                owning_milestone=f.get("owningMilestoneIfDrifted"),
            ))
            continue

        # Unstated by design
        if binding == "unstated":
            res.findings.append(Finding(
                id=fid, severity=INFO, status=INFO_S,
                title=f"{name}: design names the field but fixes no value; implementation picks {value}",
                file=where.split(" ")[0], line=policy_line if "orchestrator" in where else None,
                expected="design/01 policy tuple records a value or an explicit 'implementation-defined' note.",
                actual=f"{value} ({where})" + (f" — design physics: '{design.get('observedPhysics')}'" if design.get("observedPhysics") else ""),
                owning_milestone=f.get("owningMilestoneIfDrifted"),
                recommendation="Amend design/01 §Cache-lifecycle triggers with the chosen defaults and their derivation so the number is reviewable rather than discovered.",
            ))
            continue

        # Example-class (models/providers)
        if binding == "example":
            examples = design.get("examples", [])
            if isinstance(value, dict):
                matched = any(ex.lower() in json.dumps(value).lower() for ex in examples)
                actual_repr = value
            else:
                matched = value in examples or any(ex.lower() == str(value).lower() for ex in examples)
                actual_repr = value
            overridden = name in override_keys or any(k.startswith(name + ".") for k in override_keys)
            if value is None:
                status, sev = FAIL, REQUIRED
            else:
                status = PASS if matched else WARN_S
                sev = REQUIRED if matched else WARN
            res.findings.append(Finding(
                id=fid, severity=sev, status=status,
                title=f"{name}: design example {examples} vs implementation {actual_repr}",
                file=where.split(" ")[0], line=policy_line,
                evidence=design.get("quote"),
                expected=f"One of the design's examples {examples}, or a design amendment naming the substituted value.",
                actual=f"{actual_repr} at {where}" + (" (bench overrides the same field: intentional configured override)" if overridden else ""),
                owning_milestone=f.get("owningMilestoneIfDrifted"),
                recommendation=(f.get("note") or "") + " Resolve by owner ruling: amend the design or change the default; record either way.",
            ))
            continue

        # Range-class
        if binding == "range":
            lo, hi = design.get("min"), design.get("max")
            ok = isinstance(value, (int, float)) and lo <= value <= hi
            range_status = FAIL if value is None else (PASS if ok else WARN_S)
            range_severity = REQUIRED if value is None or ok else WARN
            res.findings.append(Finding(
                id=fid, severity=range_severity, status=range_status,
                title=f"{name}: design range [{lo}, {hi}] vs implementation {value}",
                file=where.split(" ")[0], line=policy_line, evidence=design.get("quote"),
                expected=f"{lo} <= {name} <= {hi}", actual=value,
                owning_milestone=f.get("owningMilestoneIfDrifted"),
            ))
            continue

        # Exact-class (with optional <= relation)
        design_value = design.get("value")
        relation = design.get("relation", "==")
        imp = f.get("impl", {})
        # gather every code-path value for this concept
        paths: dict[str, Any] = {}
        first_file: str | None = None
        first_line: int | None = None
        if "engineDefault" in imp:
            paths[f"DEFAULT_POLICY ({orch_path})"] = policy.get(name)
            first_file, first_line = orch_path, policy_line
        if "scannerDefault" in imp:
            sv = scanner_defaults.get(name, scanner_defaults.get(f"param:{name}"))
            paths[f"JevScanner option default ({jev_scanner_path})"] = sv
            if first_file is None:
                first_file, first_line = jev_scanner_path, _line_of(jev_scanner, name)
        if "extractPinTextDefault" in imp:
            ext_path, ext_line = locate_jev("function extractPinText", jev_heuristic_path)
            if ext_line is None:
                ext_path, ext_line = locate_jev("extractPinText", jev_heuristic_path)
            paths[f"extractPinText param default ({ext_path})"] = scanner_defaults.get("param:maxPinTokens")
            if first_file is None:
                first_file, first_line = ext_path, ext_line
        if "constant" in imp:
            const_path, const_line = locate_jev(imp["constant"], jev_scan_path, prefer_export_const=True)
            paths[f"{imp['constant']} ({const_path})"] = scanner_defaults.get(f"const:{imp['constant']}")
            if first_file is None:
                first_file, first_line = const_path, const_line
        distinct = {json.dumps(v, sort_keys=True) for v in paths.values() if v is not None}
        effective = list(paths.values())[0] if paths else value
        missing_paths = [k for k, v in paths.items() if v is None]
        def _holds(v: Any) -> bool:
            try:
                return (v <= design_value) if relation == "<=" else (v == design_value)
            except TypeError:
                return False

        bound_ok = not missing_paths and bool(paths) and all(_holds(v) for v in paths.values())
        same_number = json.dumps(effective, sort_keys=True) == json.dumps(design_value, sort_keys=True)
        inconsistent = len(distinct) > 1
        # A missing parse is a gate failure, not permission to skip the path. Cross-path
        # disagreement is REQUIRED even when every value still sits inside a <= bound:
        # production and the scanner would otherwise enforce different contracts. A single
        # tighter number that still meets the bound stays WARN. intentionalOverrides are
        # recorded separately and are not compared here.
        if missing_paths or not paths or not bound_ok:
            status, sev = FAIL, REQUIRED
        elif inconsistent:
            status, sev = FAIL, REQUIRED
        elif not same_number:
            status, sev = WARN_S, WARN
        else:
            status, sev = PASS, REQUIRED
        if missing_paths or not paths:
            disagreement = "implementation value missing"
        elif inconsistent and bound_ok:
            disagreement = "within the design bound but code paths disagree"
        elif not bound_ok:
            disagreement = "design bound missed"
        elif not same_number:
            disagreement = "within the design bound at a different number"
        else:
            disagreement = "matches the design value"
        res.findings.append(Finding(
            id=fid, severity=sev, status=status,
            title=f"{name}: {disagreement}; design {relation} {design_value} vs " + ("; ".join(f"{k}={v}" for k, v in paths.items())),
            file=first_file or jev_scanner_path, line=first_line,
            evidence=design.get("quote"),
            expected=f"{name} {relation} {design_value} on every code path, and one number per concept",
            actual={k: v for k, v in paths.items()},
            owning_milestone=f.get("owningMilestoneIfDrifted"),
            recommendation=(f.get("note") if status != PASS else None),
        ))

    # Intentional configured overrides (bench layer) -> INFO, never drift.
    for ov in baseline.get("intentionalOverrides", []):
        present = ov["field"] in override_keys
        res.findings.append(Finding(
            id=f"G2-O{len([x for x in res.findings if x.id.startswith('G2-O')]) + 1}",
            severity=INFO if present else WARN, status=INFO_S if present else WARN_S,
            title=(f"Intentional configured override: {ov['field']} at {ov['where']}" if present
                   else f"Documented override absent from implementation: {ov['field']} at {ov['where']}"),
            file=ov["where"], actual=ov["how"] if present else {"documented": ov["how"], "parsedOverrideKeys": sorted(override_keys)},
            recommendation=ov["classification"] if present else "Restore the override or remove/update its baseline record.",
            owning_milestone="M2 eval track",
        ))

    res.metrics["fieldCount"] = n
    res.status = _worst(res.findings, default=PASS, required_only=True)
    return res


# --------------------------------------------------------------------------- #
# G3 — claimed vs implemented DSH Cordis / live integration seam              #
# --------------------------------------------------------------------------- #
SEAM_CODE_SIGNALS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("CompactionEngine implementation", re.compile(r"(implements|extends)\s+[A-Za-z_.]*CompactionEngine\b|class\s+\w+CompactionEngine\b")),
    ("cordis import", re.compile(r"""from\s+["']cordis|require\(["']cordis|ctx\.(plugin|inject)\(""")),
    ("@deepseek-ai/dsh import", re.compile(r"""(?:from\s+["']|require\(\s*["']|import\(\s*["'])@deepseek-ai/dsh(?![\w-])""")),
    ("agent.runMaintenance", re.compile(r"\.runMaintenance\(\)")),
    ("ctx.sessions.flush", re.compile(r"sessions\.flush\(\)")),
    ("agent/pre-step hook", re.compile(r"""["'`]agent/pre-step["'`]|\bon\(\s*["']agent/pre-step""")),
    ("isCompactCheckpointSource", re.compile(r"\bisCompactCheckpointSource\b")),
    ("compactCheckpointSource emit", re.compile(r"compactCheckpointSource\s*:")),
    ("llmStreamCall omission", re.compile(r"llmStreamCall\s*:")),
    ("toolPairingBalanced check", re.compile(r"toolPairingBalanced(Before|After)")),
    ("dsh-token-meter parity import", re.compile(r"""(?:from\s+["']|require\(\s*["'])@deepseek-ai/dsh-token-meter""")),
    ("dsh-llm-pi-ai prefix-binding", re.compile(r"""(?:from\s+["']|require\(\s*["']|import\(\s*["'])@deepseek-ai/dsh-llm-pi-ai|ctx\.[\w.]*prefixBinding|checkPrefixBinding\(""")),
)
SEAM_DOC_CLAIMS: tuple[tuple[str, str], ...] = (
    ("docs/architecture.md", "the DSH Cordis plugin seam"),
    ("docs/architecture.md", "Live DSH compaction flow"),
    ("design/01-onto-compact.md", "Standalone DSH Cordis `CompactionEngine` plugin"),
    ("design/01-onto-compact.md", "Implement as a standalone TypeScript/Node `CompactionEngine` replacing"),
    ("design/02-eval-methodology.md", "DSH plugin E2E"),
    ("design/02-eval-methodology.md", "headless DSH `acp` and `web`/`tui` harnesses"),
    ("constitution.md", "the DSH Cordis plugin"),
    ("package.json", "@deepseek-ai"),
)
# Replay parsers, snapshots and tests legitimately reference DSH event shapes. Only
# production src/ modules outside the replay parser can satisfy a live-seam obligation.
SEAM_REPLAY_ONLY = re.compile(r"^(?:src/(?:projector|types|tokens|checkpoint)\.ts|eval/|tests/)")
# A prose or comment mention of a package is not an import. Recorded, never a seam signal.
COMMENT_PACKAGE_MENTION = re.compile(r"@deepseek-ai/[A-Za-z0-9_./-]+")


def check_dsh_plugin_seam(ctx: Context) -> CheckResult:
    """The design and architecture docs claim a DSH Cordis CompactionEngine plugin with a
    live transaction seam. This check looks for CODE implementing that seam. Absence is
    NOT_IMPLEMENTED (never PASS). Presence is PASS only if every claimed seam obligation has
    a code signal; partial presence is FAIL with the missing obligations listed."""
    res = CheckResult("G3", "Claimed vs implemented DSH Cordis / live integration seam", REQUIRED, NOT_IMPLEMENTED)
    code_hits: dict[str, list[str]] = {}
    ignored_comments: list[str] = []
    scanned = 0
    for sub in ("src", "eval", "tests"):
        if not ctx.exists(sub):
            continue
        for p in ctx.walk(sub):
            if "/dist/" in str(p):
                continue
            scanned += 1
            rel = ctx.rel(p)
            raw = ctx.read_text(p) or ""
            text = strip_ts_comments(raw)
            for label, pat in SEAM_CODE_SIGNALS:
                # Signals are read from comment-stripped text. A doc comment that names
                # @deepseek-ai/dsh-token-meter (src/tokens.ts) must not become an import.
                m = pat.search(text)
                if m and not (rel.startswith("tests/") and "dsh-token-meter" in label):
                    code_hits.setdefault(label, []).append(f"{rel}:{text.count(chr(10), 0, m.start()) + 1}")
            if len(text) == len(raw):
                for m in COMMENT_PACKAGE_MENTION.finditer(raw):
                    if text[m.start():m.end()].strip() == "" and len(ignored_comments) < 40:
                        ignored_comments.append(
                            f"{rel}:{raw.count(chr(10), 0, m.start()) + 1}:{m.group(0)}"
                        )
    pkg = json.loads(ctx.read_text("package.json") or "{}")
    deps = {**pkg.get("dependencies", {}), **pkg.get("devDependencies", {}), **pkg.get("peerDependencies", {})}
    dsh_deps = sorted(k for k in deps if k.startswith("@deepseek-ai/") or k == "cordis")
    res.metrics["filesScanned"] = scanned
    res.metrics["dshOrCordisDependencies"] = dsh_deps
    res.metrics["packageJsonFields"] = {"exports": pkg.get("exports"), "files": pkg.get("files"), "main": pkg.get("main"), "bin": pkg.get("bin")}
    # Classify hits: replay-parser references vs real seam code
    seam_labels = [lbl for lbl, _ in SEAM_CODE_SIGNALS if lbl not in ("dsh-token-meter parity import",)]
    real_seam = {
        lbl: locs for lbl, locs in code_hits.items()
        if lbl in seam_labels and any(
            l.split(":")[0].startswith("src/") and not SEAM_REPLAY_ONLY.match(l.split(":")[0])
            for l in locs
        )
    }
    replay_only = {lbl: locs for lbl, locs in code_hits.items() if lbl not in real_seam}
    res.metrics["seamCodeSignals"] = real_seam
    res.metrics["replayParserReferencesOnly"] = replay_only
    res.metrics["ignoredCommentMentions"] = ignored_comments

    doc_claims: list[tuple[str, str, int | None]] = []
    for rel, needle in SEAM_DOC_CLAIMS:
        text = ctx.read_text(rel) or ""
        ln = _line_of(text, needle)
        if ln:
            doc_claims.append((rel, needle, ln))
    res.metrics["docClaims"] = [{"file": f, "claim": c, "line": l} for f, c, l in doc_claims]

    obligations = [lbl for lbl, _ in SEAM_CODE_SIGNALS]
    missing = [o for o in obligations if o not in real_seam]
    if not real_seam:
        res.findings.append(Finding(
            id="G3-1", severity=REQUIRED, status=NOT_IMPLEMENTED,
            title="DSH Cordis CompactionEngine plugin: claimed in design/architecture/constitution, zero implementing code",
            file="docs/architecture.md", line=next((l for f, c, l in doc_claims if f == "docs/architecture.md"), None),
            evidence="; ".join(f"{f}:{l} '{c}'" for f, c, l in doc_claims[:4]),
            expected="A module exporting a CompactionEngine wired to the DSH transaction seam (agent/pre-step, runMaintenance, sessions.flush, compaction/summary commit).",
            actual=(
                f"No production src/ module outside replay-only files implements CompactionEngine or imports cordis/@deepseek-ai/*; "
                f"package.json carries {dsh_deps or 'no DSH/Cordis dependency'}. "
                + (
                    "Replay/test references are event-shape knowledge, not a live seam."
                    if replay_only
                    else "No code signal remains after comment stripping; package names that occur only in comments are ignored."
                )
            ),
            owning_milestone="M3 (design/02 L3 'DSH plugin E2E'); needs a goals/ file — none exists yet",
            recommendation="Track as NOT_IMPLEMENTED until the seam lands; until then every 'live DSH compaction' statement in docs/architecture.md is forward-looking and should be marked so.",
        ))
        res.findings.append(Finding(
            id="G3-2", severity=REQUIRED, status=NOT_IMPLEMENTED,
            title="Seam obligations with no code signal",
            file="design/01-onto-compact.md",
            expected="Each design-named seam API appears in code.", actual=missing,
            owning_milestone="M3",
            recommendation="Use this list as the M3 acceptance checklist; each item must flip to a code signal before G3 can leave NOT_IMPLEMENTED.",
        ))
        res.status = NOT_IMPLEMENTED
        if ignored_comments:
            res.findings.append(Finding(
                id="G3-C", severity=INFO, status=INFO_S,
                title="Package mentions that exist only in comments are not a Cordis seam",
                file="src/tokens.ts" if any("tokens.ts" in item for item in ignored_comments) else None,
                actual=ignored_comments,
                recommendation="Do not treat a doc comment naming @deepseek-ai/* as an import or as evidence the seam exists.",
            ))
    elif real_seam and missing:
        res.findings.append(Finding(
            id="G3-1", severity=REQUIRED, status=FAIL,
            title="DSH seam partially implemented; obligations missing", file="src",
            expected="All seam obligations present.", actual={"present": real_seam, "missing": missing},
            owning_milestone="M3",
        ))
        res.status = FAIL
    elif real_seam:
        res.findings.append(Finding(id="G3-1", severity=REQUIRED, status=PASS, title="DSH seam implemented with all claimed obligations", actual=real_seam))
        res.status = PASS
    # Dependency absence is always at least WARN even if code somehow exists without the dep.
    if real_seam and not dsh_deps:
        res.findings.append(Finding(id="G3-3", severity=WARN, status=WARN_S, title="Seam code present but package.json declares no @deepseek-ai/* or cordis dependency", file="package.json", owning_milestone="M3"))
    return res


# --------------------------------------------------------------------------- #
# G4 — public API hygiene                                                     #
# --------------------------------------------------------------------------- #
TS_DECL = re.compile(r"^export\s+(?:declare\s+)?(?:async\s+)?(function|const|class|enum|interface|type)\s+([A-Za-z_]\w*)", re.M)
MODULE_ROLE = {
    "types": "engine-core (types)", "tokens": "engine-core", "projector": "engine-core", "jev-scanner": "engine-core",
    "checkpoint": "engine-core", "orchestrator": "engine-core", "diagnostics": "engine-core (observability)",
    "llm-client": "infrastructure (OpenAI-compatible transport)", "env": "environment bootstrap (side-effectful)",
    "replay": "offline bench + CLI",
}
# Proposed minimal stable API: what contract.md says callers rely on, minus bench/env internals.
PROPOSED_STABLE_API: dict[str, list[str]] = {
    "types": ["* (all type/interface exports)"],
    "tokens": ["estimateTextTokens", "estimateMessage", "estimateFramedSummaryTokens", "trimAtBoundary", "boundHeadTail", "boundHeadTailWithRules"],
    "projector": ["loadDshSessionFile", "parseDshJsonl", "projectSessionSpan", "projectLiveSurface", "buildTurnOutline", "formatTurnOutline", "serializeStepCardForJev", "extractCardConstraintHints", "CONSTRAINT_CUE_RE"],
    "jev-scanner": ["JevScanner", "buildOverlappingWindows", "runDeterministicFallbackScan", "extractPinText", "isPassiveNotificationBanner", "sanitizeEpisodeMenu", "computeChooseDistributionMetrics"],
    "checkpoint": ["parseCheckpoint", "serializeCheckpoint", "buildSlimManifest", "mergeEpisodes", "mergeAndEnforceInstinctCap", "mergeInstinctPair", "instinctSeverityScore", "evaluateInstinctApplicability", "scopePinnedConstraints", "isPinRendered", "isGlobalSafetyPinText", "extractPinExpiry", "extractPremiseIdentifiers", "deduplicateBullets", "decayClosedSummary", "assertShrinkInvariant", "ShrinkInvariantError"],
    "orchestrator": ["OntoCompactOrchestrator", "selectCompactionPlan", "buildHotPrefixRequest", "DEFAULT_POLICY", "HotPrefixIntegrityError", "countBlockedPinMutations", "verifyExactRefs", "parseScopedNextSteps", "detectCrossEpisodePathDependencies"],
    "diagnostics": ["buildDiagnosticReceipt", "validateDiagnosticReceipt", "appendDiagnosticReceiptJsonl", "computePrefixDigest", "computeCacheHitRatio", "computeQuantiles", "computeThresholdBands"],
}
PROPOSED_SUBPATH_EXPORTS = {
    "onto-compact/replay": "runOfflineReplay, scoreAgainstRubric, scoreAgainstRubricWithJev, compute24hProjection, runFreestyleSessionCritique, createDeterministicMockLlm (+ CLI bin onto-compact-replay)",
    "onto-compact/env": "createConfiguredJevBackend, loadJevEnv, resolveDocVerifyEnvPath (bench/tooling only; mutates process.env, shells out to git)",
    "onto-compact/llm-client": "OpenAICompatibleLlmClient (transport; swappable by the DSH plugin seam)",
}


def check_public_api_hygiene(ctx: Context) -> CheckResult:
    """src/index.ts uses `export *` over every module, making bench CLI code, env bootstrap
    that mutates process.env, and dozens of internal helpers part of the library surface.
    WARN-level: identify the leak, verify import is side-effect free, and propose the minimal
    stable API (as data — this track edits nothing)."""
    res = CheckResult("G4", "Public API hygiene (src/index.ts surface)", WARN, PASS)
    index = ctx.read_text("src/index.ts")
    if index is None:
        res.status = ERROR
        res.notes.append("src/index.ts missing")
        return res
    index_code = strip_ts_comments(index)
    exports_star = re.findall(r'^export\s+\*\s+from\s+["\']\./([\w-]+)\.js["\'];', index_code, re.M)
    named = re.findall(r'^export\s+\{([^}]+)\}\s+from', index_code, re.M)
    res.metrics["exportStarModules"] = exports_star
    res.metrics["namedReexports"] = named
    per_module: dict[str, dict[str, list[str]]] = {}
    total_values = 0
    total_types = 0
    for mod in exports_star:
        text = strip_ts_comments(ctx.read_text(f"src/{mod}.ts") or "")
        values, types_ = [], []
        for m in TS_DECL.finditer(text):
            (values if m.group(1) in ("function", "const", "class", "enum") else types_).append(m.group(2))
        per_module[mod] = {"role": MODULE_ROLE.get(mod, "unknown"), "values": values, "types": types_}
        total_values += len(values)
        total_types += len(types_)
    res.metrics["perModule"] = per_module
    res.metrics["totalRuntimeValues"] = total_values
    res.metrics["totalTypes"] = total_types

    contract = ctx.read_text("docs/modules/core/contract.md") or ""
    table = contract.split("## Public surface", 1)[-1].split("## Side effects", 1)[0] if "## Public surface" in contract else ""
    contract_names = set(re.findall(r"`([A-Za-z_]\w*)", table))
    undocumented = sorted(v for mod in per_module for v in per_module[mod]["values"] if v not in contract_names)
    res.metrics["valuesNotNamedInContract"] = undocumented

    if not exports_star and not named:
        res.findings.append(Finding(id="G4-0", severity=WARN, status=WARN_S, title="src/index.ts exports nothing", file="src/index.ts"))
    for mod in exports_star:
        if mod in ("replay", "env", "llm-client"):
            res.findings.append(Finding(
                id=f"G4-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
                title=f"`export *` leaks {MODULE_ROLE[mod]} into the library entry",
                file="src/index.ts", line=_line_of(index, f'./{mod}.js'),
                expected=f"Entry exports engine-core only; `{mod}` lives behind a subpath: {PROPOSED_SUBPATH_EXPORTS.get('onto-compact/' + mod)}",
                actual=f"export * from \"./{mod}.js\" -> {len(per_module[mod]['values'])} runtime values: {per_module[mod]['values'][:6]}{'…' if len(per_module[mod]['values']) > 6 else ''}",
                owning_milestone="M3 (packaging consumed by the DSH plugin seam)",
                recommendation="Replace `export *` with an explicit allowlist (see proposedStableApi) and move replay/env/llm-client to package.json `exports` subpaths.",
            ))
    if exports_star:
        res.findings.append(Finding(
            id=f"G4-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
            title="Wildcard `export *` over every module: no explicit public allowlist",
            file="src/index.ts", evidence="\n".join(l for l in index.splitlines() if "export *" in l),
            expected="An explicit `export { … } from` allowlist so adding an internal helper cannot widen the public API by accident.",
            actual=f"{len(exports_star)} wildcard re-exports; {total_values} runtime values + {total_types} types public; {len(undocumented)} runtime values not named in contract.md: {undocumented[:12]}{'…' if len(undocumented) > 12 else ''}",
            owning_milestone="M3",
        ))
    pkg = json.loads(ctx.read_text("package.json") or "{}")
    if "exports" not in pkg:
        res.findings.append(Finding(
            id=f"G4-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
            title="package.json has no `exports` map (and no `files` allowlist): every dist/*.js is deep-importable",
            file="package.json", expected="`exports` with `.` and `./replay`, `./env`, `./llm-client` subpaths; `files: [\"dist\"]`",
            actual={"main": pkg.get("main"), "types": pkg.get("types"), "exports": pkg.get("exports"), "files": pkg.get("files")},
            owning_milestone="M3",
        ))
    # Do not execute live dist/: it could change after hashing and module import is
    # not required for this static API-hygiene gate. This also makes zero-live-call
    # operation independent of whatever a concurrent M2 build last emitted.
    res.metrics["importSideEffectProbe"] = {
        "attempted": False,
        "reason": "disabled to keep execution inside the fingerprinted, zero-live-call static snapshot",
    }
    res.metrics["proposedStableApi"] = PROPOSED_STABLE_API
    res.metrics["proposedSubpathExports"] = PROPOSED_SUBPATH_EXPORTS
    res.findings.append(Finding(
        id=f"G4-{len(res.findings) + 1}", severity=INFO, status=INFO_S,
        title="Proposed minimal stable API (not applied; this track edits nothing)",
        file="docs/modules/core/contract.md",
        actual={"entry": PROPOSED_STABLE_API, "subpaths": PROPOSED_SUBPATH_EXPORTS},
        recommendation="Mirror into docs/modules/core/contract.md §Public surface and src/index.ts in the M3 packaging change; keep contract.md as the allowlist's source of truth.",
        owning_milestone="M3",
    ))
    res.status = _worst(res.findings, default=PASS)
    return res


# --------------------------------------------------------------------------- #
# G5 — module size / complexity (maintainability signals)                     #
# --------------------------------------------------------------------------- #
SIZE_TARGETS = ("src/orchestrator.ts", "src/jev-scanner.ts", "src/replay.ts", "src/checkpoint.ts", "src/projector.ts", "src/diagnostics.ts", "eval/l2/src/grader.ts", "eval/l2/src/runner.ts", "eval/l2/src/cli.ts", "eval/l2/src/schema.ts")
LINES_WARN = 800
FUNC_LINES_WARN = 150
DECISIONS_WARN = 60
DECISION_RE = re.compile(r"\b(if|for|while|case|catch)\b|&&|\|\||\?\.")
_FUNC_DECL = re.compile(
    r"^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^\n{]*>)?\s*\(",
    re.M,
)
_METHOD_HEAD = re.compile(
    r"^(\s*)(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)+(\w+)\s*(?:<[^\n{]*>)?\s*(?:\(|$)",
    re.M,
)
_CTOR_DECL = re.compile(r"^(\s*)constructor\s*(?:\(|$)", re.M)
_CLASS_DECL = re.compile(r"^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)", re.M)
SKIP_FUNC_NAMES = {"if", "for", "while", "switch", "catch", "return", "function"}


def _declaration_spans(text: str) -> list[tuple[str, int, int]]:
    """Span each declaration until the next declaration at the same or outer indent.

    Brace counting is wrong for this tree: regex literals contain braces, and return
    types contain brace groups. Indent is the stable structure of these
    sources and does not depend on a TypeScript parser.
    """
    lines = text.splitlines()
    starts: list[tuple[int, str, int]] = []
    for i, line in enumerate(lines):
        klass = _CLASS_DECL.match(line)
        matched = _FUNC_DECL.match(line) or _METHOD_HEAD.match(line) or _CTOR_DECL.match(line)
        if klass:
            # A class closes every declaration at the same or deeper indent. Its
            # methods are measured on their own; the class itself is not a function.
            starts.append((i, f"class {klass.group(2)}", len(klass.group(1))))
            continue
        if not matched:
            continue
        name = matched.group(2) if matched.re is not _CTOR_DECL else "constructor"
        indent = len(matched.group(1))
        # Top-level `name(` is a call or a type position, not a method. Methods in
        # this tree are indented at least one level inside the class. A signature
        # may break before its parameter list, so confirm a '(' before the body.
        if matched.re is not _FUNC_DECL and indent < 2:
            continue
        # `private readonly field: T;` shares the method-head prefix but is not a
        # declaration. A real signature has '(' before ';' or '{'.
        lookahead = "\n".join(lines[i:i + 24])
        paren = lookahead.find("(")
        stop = min((n for n in (lookahead.find(";"), lookahead.find("{")) if n >= 0), default=-1)
        if paren < 0 or (stop >= 0 and paren > stop):
            continue
        if name in SKIP_FUNC_NAMES:
            continue
        starts.append((i, name, indent))
    spans: list[tuple[str, int, int]] = []
    for idx, (start, name, indent) in enumerate(starts):
        end = len(lines) - 1
        for nxt, _name, nxt_indent in starts[idx + 1:]:
            if nxt_indent <= indent:
                end = nxt - 1
                break
        while end > start and not lines[end].strip():
            end -= 1
        if name.startswith("class "):
            continue
        body = strip_ts_comments("\n".join(lines[start:end + 1]))
        spans.append((name, end - start + 1, len(DECISION_RE.findall(body))))
    return spans


def _ts_metrics(text: str) -> dict[str, Any]:
    lines = text.splitlines()
    code = [line for line in lines if line.strip() and not line.strip().startswith(("//", "*", "/*"))]
    funcs = _declaration_spans(text)
    biggest = max(funcs, key=lambda f: f[1], default=("—", 0, 0))
    most_complex = max(funcs, key=lambda f: f[2], default=("—", 0, 0))
    return {
        "lines": len(lines), "codeLines": len(code), "functions": len(funcs),
        "maxFunction": {"name": biggest[0], "lines": biggest[1], "decisions": biggest[2]},
        "maxDecisions": {"name": most_complex[0], "lines": most_complex[1], "decisions": most_complex[2]},
        "overFuncLinesWarn": sorted([{"name": f[0], "lines": f[1]} for f in funcs if f[1] > FUNC_LINES_WARN], key=lambda x: -x["lines"]),
        "overDecisionsWarn": sorted([{"name": f[0], "decisions": f[2]} for f in funcs if f[2] > DECISIONS_WARN], key=lambda x: -x["decisions"]),
    }


def check_module_size_complexity(ctx: Context, extra_targets: list[str] | None = None) -> CheckResult:
    """Lines / largest function / decision density for the orchestrator, scanner, replay and
    checkpoint modules. WARN only: a maintainability signal, never a correctness failure."""
    res = CheckResult("G5", "Module size and complexity (maintainability signal)", WARN, PASS)
    targets = list(SIZE_TARGETS) + [t for t in (extra_targets or []) if t not in SIZE_TARGETS]
    per: dict[str, Any] = {}
    for rel in targets:
        text = ctx.read_text(rel)
        if text is None:
            continue
        m = _ts_metrics(text)
        per[rel] = m
        if m["lines"] > LINES_WARN:
            res.findings.append(Finding(
                id=f"G5-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
                title=f"{rel}: {m['lines']} lines (threshold {LINES_WARN}); largest function `{m['maxFunction']['name']}` {m['maxFunction']['lines']} lines / {m['maxFunction']['decisions']} decision points",
                file=rel, expected=f"<= {LINES_WARN} lines; <= {FUNC_LINES_WARN} lines per function; <= {DECISIONS_WARN} decision points per function",
                actual=m, owning_milestone="M3+ refactor (post-M2 freeze; WARN only)",
                recommendation="Split by pass (Pass 0/1/2/3 + receipt) or by mode (hot/cold) once M2 lands; do not refactor mid-M2.",
            ))
    res.metrics["thresholds"] = {"lines": LINES_WARN, "functionLines": FUNC_LINES_WARN, "decisions": DECISIONS_WARN}
    res.metrics["perModule"] = per
    res.status = _worst(res.findings, default=PASS)
    return res


# --------------------------------------------------------------------------- #
# G6 — secret / session-literal scan                                          #
# --------------------------------------------------------------------------- #
SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("openai-style key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("aws access key id", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("github token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    ("slack token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("private key block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("url-embedded credentials", re.compile(r"[a-z][a-z0-9+.-]*://[^/\s:@\"']+:[^@\s\"']{6,}@")),
    ("assigned secret literal", re.compile(r"""(?i)\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|typesafe_api_key|token)\b\s*[:=]\s*["'][^"'\s]{8,}["']""")),
    ("bearer literal", re.compile(r"""(?i)\bauthorization\s*[:=]\s*["']?bearer\s+[A-Za-z0-9._~+/=-]{16,}""")),
    ("typesafe key env assignment with value", re.compile(r"\bTYPESAFE_API_KEY\s*=\s*[^\s\"'<>$][^\s\"']{7,}")),
)
SECRET_PLACEHOLDER_EXEMPT = re.compile(r"""(?i)(your[_-]|<[^>]+>|\$\{|process\.env|x{6,}|\*{3,}|example|placeholder|dummy|redacted|change[_-]?me|\.\.\.)""")
SESSION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("macOS user home path", re.compile(r"/Users/[A-Za-z0-9_-]+")),
    ("linux user home path", re.compile(r"/home/[A-Za-z0-9_-]+")),
    ("windows user path", re.compile(r"[A-Z]:\\Users\\[A-Za-z0-9_-]+", re.I)),
    ("private LAN ip", re.compile(r"\b192\.168\.\d{1,3}\.\d{1,3}\b")),
    ("hostname literal", re.compile(r"\b(DEV-DESKTOP|peer-laptop|peer-laptop)\b")),
    ("owner handle", re.compile(r"\b(emliunix|yuhui-liu|emnix_)\b", re.I)),
)
# The L2 corpus and the design documents deliberately carry session literals: cases test exact
# anchor recall (SHAs, worktree paths, task ids). Those trees are exempt from the WARN and
# reported as counts only.
SESSION_EXEMPT_TREES = ("eval/l2/corpus/", "design/", "worklog/evidence/", "experiments/architecture-gates/")
GITIGNORE_MUST_CONTAIN = (".env.doc-verify",)
GITIGNORE_SHOULD_CONTAIN = (".env", ".env.*", "*.pem", "*.key")


def _scan_text(text: str) -> list[tuple[str, int, str]]:
    out: list[tuple[str, int, str]] = []
    for label, pat in SECRET_PATTERNS:
        for m in pat.finditer(text):
            snippet = m.group(0)
            if SECRET_PLACEHOLDER_EXEMPT.search(snippet):
                continue
            # Evidence must be actionable without persisting the suspected secret.
            digest = hashlib.sha256(snippet.encode("utf-8", errors="replace")).hexdigest()[:12]
            redacted = f"<redacted; chars={len(snippet)}; sha256={digest}>"
            out.append((label, text.count("\n", 0, m.start()) + 1, redacted))
    return out


def check_secret_session_literals(ctx: Context) -> CheckResult:
    """Scan every file git would track (plus experiment fixtures) for credential-shaped
    literals (REQUIRED) and environment/session literals (WARN; src/ is already covered by
    P-core-17 for 5 words — this supplements it). The protected credential file is never
    opened; its name is recorded as skipped and its ignore status is verified via git."""
    res = CheckResult("G6", "Secret and session-literal scan", REQUIRED, PASS)
    files = ctx.walk(respect_gitignore=True)
    # also include our own fixtures even if the evidence dir is ignored (fixtures are tracked, evidence is not)
    res.metrics["filesScanned"] = len(files)
    secret_hits: list[tuple[str, str, int, str]] = []
    session_counts: dict[str, dict[str, int]] = {}
    session_samples: dict[str, list[str]] = {}
    for p in files:
        rel = ctx.rel(p)
        text = ctx.read_text(p) or ""
        for label, line, snippet in _scan_text(text):
            secret_hits.append((rel, label, line, snippet))
        for label, pat in SESSION_PATTERNS:
            c = len(pat.findall(text))
            if c:
                session_counts.setdefault(rel, {})[label] = c
                if not rel.startswith(SESSION_EXEMPT_TREES) and len(session_samples.get(rel, [])) < 3:
                    m = pat.search(text)
                    session_samples.setdefault(rel, []).append(f"{label} '{m.group(0)}' at line {text.count(chr(10), 0, m.start()) + 1}" if m else label)
    res.metrics["secretHits"] = [{"file": f, "kind": k, "line": l, "snippet": s} for f, k, l, s in secret_hits]
    non_exempt_session = {k: v for k, v in session_counts.items() if not k.startswith(SESSION_EXEMPT_TREES)}
    exempt_session = {k: v for k, v in session_counts.items() if k.startswith(SESSION_EXEMPT_TREES)}
    res.metrics["sessionLiteralsNonExempt"] = non_exempt_session
    res.metrics["sessionLiteralsExemptTrees"] = exempt_session
    for f, k, l, s in secret_hits:
        res.findings.append(Finding(
            id=f"G6-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL,
            title=f"Credential-shaped literal ({k})", file=f, line=l, evidence=s,
            expected="No credential-shaped literal in any file git would track.", actual=s,
            owning_milestone="Immediate (owner)",
            recommendation="Rotate if real; otherwise replace with a non-secret placeholder. Seeded fixtures under experiments/architecture-gates/fixtures/seeded/ are exempt from this rule only during red-capability runs.",
        ))
    for rel, labels in sorted(non_exempt_session.items()):
        res.findings.append(Finding(
            id=f"G6-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
            title=f"Environment/session literal outside the eval corpus: {rel}", file=rel,
            actual=labels, evidence="; ".join(session_samples.get(rel, [])) or None,
            expected="Environment-specific values injected via config/env, not hardcoded in src or experiments.",
            owning_milestone="M3 (DSH plugin config seam) for src/; M2 eval track for eval/l2/src",
            recommendation="P-core-17 bans 5 words in src/; consider extending the ban list to hosts/homes/owner handles, or route provider+endpoint through the plugin policy seam.",
        ))
    if exempt_session:
        res.findings.append(Finding(
            id=f"G6-{len(res.findings) + 1}", severity=INFO, status=INFO_S,
            title="Session literals in exempt trees (by design: eval cases test exact anchor recall)", actual=exempt_session,
            recommendation="Keep out of src/; these are expected in eval/l2/corpus and design/.",
        ))
    # Protected file handling + gitignore breadth
    gi = ctx.read_text(".gitignore") or ""
    ignored_entries = {ln.strip() for ln in gi.splitlines() if ln.strip() and not ln.lstrip().startswith("#")}
    missing_must = [e for e in GITIGNORE_MUST_CONTAIN if e not in ignored_entries]
    missing_should = [e for e in GITIGNORE_SHOULD_CONTAIN if e not in ignored_entries]
    env_path = ctx.resolve(".env.doc-verify")
    env_info: dict[str, Any] = {"present": env_path.exists() or env_path.is_symlink(), "isSymlink": env_path.is_symlink()}
    if env_path.is_symlink():
        try:
            target = os.readlink(env_path)
            env_info["symlinkTarget"] = target
            env_info["targetInsideRepo"] = str(Path(target).resolve()).startswith(str(ctx.root.resolve()))
        except OSError:
            env_info["symlinkTarget"] = "unreadable"
    r = ctx.git("check-ignore", "-q", ".env.doc-verify")
    env_info["gitIgnored"] = (r is not None and r[0] == 0)
    env_info["openedByThisCheck"] = False
    res.metrics["protectedEnvFile"] = env_info
    if env_info["present"] and not env_info["gitIgnored"]:
        res.findings.append(Finding(id=f"G6-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL, title=".env.doc-verify exists but is NOT git-ignored", file=".gitignore", owning_milestone="Immediate"))
    for e in missing_must:
        res.findings.append(Finding(id=f"G6-{len(res.findings) + 1}", severity=REQUIRED, status=FAIL, title=f".gitignore lacks required entry {e!r}", file=".gitignore", owning_milestone="Immediate"))
    if missing_should:
        res.findings.append(Finding(
            id=f"G6-{len(res.findings) + 1}", severity=WARN, status=WARN_S,
            title=".gitignore protects only the one named env file; a stray .env / *.pem / *.key would be tracked", file=".gitignore",
            expected=f"entries: {GITIGNORE_SHOULD_CONTAIN}", actual=f"missing: {missing_should}", owning_milestone="Immediate",
            recommendation="Add `.env`, `.env.*` (keep `!.env.example`), `*.pem`, `*.key`.",
        ))
    if ctx.protected_skipped:
        res.findings.append(Finding(id=f"G6-{len(res.findings) + 1}", severity=INFO, status=INFO_S, title="Protected credential paths skipped (never opened)", actual=sorted(set(ctx.protected_skipped))))
    res.status = _worst(res.findings, default=PASS, required_only=True)
    return res


# --------------------------------------------------------------------------- #
# G7 — reproducibility debt                                                   #
# --------------------------------------------------------------------------- #
def _sha256_file(ctx: Context, p: Path) -> str | None:
    fp = ctx.fingerprint(p)
    return fp.sha256 if fp else None


def git_state(ctx: Context) -> dict[str, Any]:
    """Pure read of git state; also used with synthetic values by the red-capability harness."""
    head = ctx.git("rev-parse", "--verify", "HEAD")
    head_sha = head[1].strip() if head and head[0] == 0 else None
    branch = ctx.git("rev-parse", "--abbrev-ref", "HEAD")
    remote = ctx.git("remote", "-v")
    remotes = [ln for ln in (remote[1].splitlines() if remote and remote[0] == 0 else []) if ln.strip()]
    status = ctx.git("status", "--porcelain", "--untracked-files=all")
    lines = [ln for ln in (status[1].splitlines() if status and status[0] == 0 else []) if ln.strip()]
    untracked = [ln[3:] for ln in lines if ln.startswith("??")]
    modified = [ln[3:] for ln in lines if ln[:2].strip() in ("M", "MM", "AM", "T", "R", "D", "A")]
    tracked = ctx.git("ls-files")
    tracked_n = len([ln for ln in (tracked[1].splitlines() if tracked and tracked[0] == 0 else []) if ln])
    return {
        "headSha": head_sha, "branch": (branch[1].strip() if branch and branch[0] == 0 else None), "unbornBranch": head_sha is None,
        "remotes": remotes, "trackedFiles": tracked_n, "untrackedFiles": len(untracked), "modifiedTrackedFiles": len(modified),
        "untrackedSample": untracked[:12],
    }


def evaluate_git_state(state: dict[str, Any]) -> list[Finding]:
    out: list[Finding] = []
    if state.get("unbornBranch"):
        out.append(Finding(
            id="G7-1", severity=REQUIRED, status=FAIL,
            title="Repository has zero commits: every source, test, design and lock file is untracked; no version pins any inspected file",
            file=".git/HEAD", expected="A committed HEAD with a clean or described working tree so a snapshot can be named.",
            actual={"trackedFiles": state.get("trackedFiles"), "untrackedFiles": state.get("untrackedFiles"), "branch": state.get("branch"), "sample": state.get("untrackedSample")},
            owning_milestone="Immediate (owner): initial commit of the M1.6 freeze before M2 lands on top",
            recommendation="Commit the M1.6-frozen tree (per working memory M1.6 is complete but uncommitted) so M2 changes are a diff rather than a whole-tree replacement. This gate does not perform git mutations.",
        ))
    elif state.get("modifiedTrackedFiles", 0) > 0 or state.get("untrackedFiles", 0) > 0:
        out.append(Finding(
            id="G7-1", severity=WARN, status=WARN_S,
            title="Working tree dirty: snapshot includes uncommitted state",
            actual={"modifiedTrackedFiles": state.get("modifiedTrackedFiles"), "untrackedFiles": state.get("untrackedFiles"), "head": state.get("headSha")},
            owning_milestone="n/a (informational during active work)",
        ))
    else:
        out.append(Finding(id="G7-1", severity=REQUIRED, status=PASS, title="HEAD committed and tree clean", actual={"head": state.get("headSha")}))
    if not state.get("remotes"):
        out.append(Finding(id="G7-2", severity=WARN, status=WARN_S, title="No git remote configured: no off-machine history", owning_milestone="Immediate (owner)"))
    return out


def check_reproducibility(ctx: Context) -> CheckResult:
    """Untracked/uncommitted source; lock integrity for experiment fixtures; stale dist risk;
    load-bearing gitignored artifacts. Git is read only; nothing is mutated."""
    res = CheckResult("G7", "Reproducibility debt (git state, locks, dist, load-bearing ignored artifacts)", REQUIRED, PASS)
    state = git_state(ctx)
    res.metrics["git"] = state
    res.findings.extend(evaluate_git_state(state))

    # Lock integrity for every eval/l2 corpus version
    locks: dict[str, Any] = {}
    for lock_path in sorted(ctx.resolve("eval/l2/corpus").glob("*/lock.sha256.json")):
        ver = lock_path.parent.name
        try:
            manifest = json.loads(ctx.read_text(lock_path) or "{}")
        except json.JSONDecodeError as e:
            locks[ver] = {"error": f"unparseable lock: {e}"}
            res.findings.append(Finding(id=f"G7-L{len(locks)}", severity=REQUIRED, status=FAIL, title=f"Unparseable lock manifest", file=ctx.rel(lock_path), owning_milestone="M2 eval track"))
            continue
        entries = []
        for e in manifest.get("entries", []):
            p = ctx.resolve(e["path"])
            exists = p.is_file()
            actual = _sha256_file(ctx, p) if exists else None
            ok = actual == e.get("sha256")
            entries.append({"key": e.get("key"), "path": e["path"], "expected": e.get("sha256", "")[:12], "actual": (actual or "MISSING")[:12], "optional": bool(e.get("optional")), "ok": ok, "exists": exists})
        locks[ver] = {"schemaVersion": manifest.get("schemaVersion"), "generatedAt": manifest.get("generatedAt"), "entries": entries, "allOk": all(x["ok"] for x in entries)}
        bad = [x for x in entries if not x["ok"] and not x["optional"]]
        if bad:
            res.findings.append(Finding(id=f"G7-L{len(locks)}", severity=REQUIRED, status=FAIL, title=f"Lock {ver}: required artifact hash mismatch", file=ctx.rel(lock_path), actual=bad, owning_milestone="M2 eval track"))
        missing_optional = [x for x in entries if not x["ok"] and x["optional"]]
        if any(x["exists"] and x["ok"] and x["optional"] for x in entries):
            res.findings.append(Finding(
                id=f"G7-L{len(locks)}", severity=WARN, status=WARN_S,
                title=f"Lock {ver}: golden rubric is marked `optional` and lives under gitignored worklog/evidence/ — unverifiable in a clean checkout",
                file=ctx.rel(lock_path), actual=[x["path"] for x in entries if x["optional"]],
                expected="Locked artifacts versioned with the lock, or an explicit fetch recipe in the lock note.", owning_milestone="M2 eval track",
            ))
    res.metrics["locks"] = locks

    # Dist staleness: every src module must have a dist twin no older than the source, and every
    # exported symbol must appear in the emitted d.ts. Also record that dist is gitignored.
    dist: dict[str, Any] = {"rootDist": {}, "evalL2Dist": {}, "gitignored": "dist/" in (ctx.read_text(".gitignore") or "")}
    for src_dir, dist_dir, key in (("src", "dist", "rootDist"), ("eval/l2/src", "eval/l2/dist/src", "evalL2Dist")):
        for s in sorted(ctx.resolve(src_dir).glob("*.ts")):
            if s.name.startswith("__"):
                continue
            d = ctx.resolve(dist_dir) / (s.stem + ".js")
            entry: dict[str, Any] = {"distExists": d.is_file()}
            if d.is_file():
                sm, dm = ctx.mtime(s), ctx.mtime(d)
                entry["srcMtime"] = _dt.datetime.fromtimestamp(sm, tz=_dt.timezone.utc).isoformat(timespec="seconds") if sm else None
                entry["distMtime"] = _dt.datetime.fromtimestamp(dm, tz=_dt.timezone.utc).isoformat(timespec="seconds") if dm else None
                entry["stale"] = (sm is not None and dm is not None and dm < sm)
                dts = ctx.resolve(dist_dir) / (s.stem + ".d.ts")
                entry["dtsExists"] = dts.is_file()
                if dts.is_file():
                    stext = strip_ts_comments(ctx.read_text(s) or "")
                    dtext = ctx.read_text(dts) or ""
                    missing_syms = [m.group(2) for m in TS_DECL.finditer(stext) if not re.search(rf"\b{re.escape(m.group(2))}\b", dtext)]
                    entry["exportsMissingFromDts"] = missing_syms
            dist[key][f"{src_dir}/{s.name}"] = entry
    stale = [k for k, v in {**dist["rootDist"], **dist["evalL2Dist"]}.items() if v.get("stale")]
    missing_dist = [k for k, v in {**dist["rootDist"], **dist["evalL2Dist"]}.items() if not v.get("distExists")]
    missing_syms = {k: v["exportsMissingFromDts"] for k, v in {**dist["rootDist"], **dist["evalL2Dist"]}.items() if v.get("exportsMissingFromDts")}
    missing_dts = [k for k, v in {**dist["rootDist"], **dist["evalL2Dist"]}.items() if v.get("distExists") and not v.get("dtsExists")]
    newest = max((v.get("distMtime") or "" for v in dist["rootDist"].values()), default=None)
    dist["rootDistNewestMtime"] = newest
    res.metrics["dist"] = dist
    if stale:
        res.findings.append(Finding(id=f"G7-D{len(res.findings)}", severity=WARN, status=WARN_S, title="Stale dist: compiled output older than its source", actual=stale, owning_milestone="n/a (rebuild before `node dist/replay.js`; `npm run replay` already builds first)"))
    if missing_dist:
        res.findings.append(Finding(id=f"G7-D{len(res.findings)}", severity=WARN, status=WARN_S, title="Source module has no compiled twin in dist/", actual=missing_dist, owning_milestone="n/a (rebuild)"))
    if missing_syms:
        res.findings.append(Finding(id=f"G7-D{len(res.findings)}", severity=WARN, status=WARN_S, title="dist/*.d.ts lacks symbols exported by src", actual=missing_syms, owning_milestone="n/a (rebuild)"))
    if missing_dts:
        res.findings.append(Finding(id=f"G7-D{len(res.findings)}", severity=WARN, status=WARN_S, title="Compiled module has no declaration twin in dist/", actual=missing_dts, owning_milestone="n/a (rebuild)"))
    if not stale and not missing_dist and not missing_syms and not missing_dts and dist["rootDist"]:
        res.findings.append(Finding(id=f"G7-D{len(res.findings)}", severity=INFO, status=PASS, title="dist/ is fresh at snapshot time (every module compiled after its last source edit)", actual={"newest": newest}, recommendation="Point-in-time observation; dist/ is gitignored so this holds only until the next src edit."))
    res.findings.append(Finding(
        id=f"G7-D{len(res.findings)}", severity=WARN, status=WARN_S,
        title="dist/ and eval/l2/dist/ are gitignored with no versioned build snapshot or CI rebuild recipe",
        file=".gitignore", expected="Either a committed build attestation (lockfile + `npm ci && npm run build` in CI) or a content hash of dist recorded with each evidence report.",
        actual={"distGitignored": dist["gitignored"], "newestRootDistMtime": newest}, owning_milestone="M2 eval track (record dist hash in replay receipts)",
    ))

    # Load-bearing gitignored artifacts
    load_bearing = []
    for rel, why in (
        ("worklog/evidence/ac193334/session.v4.jsonl.zstd", "the only recorded DSH session every replay verification (design/01 §Verification) depends on"),
        ("worklog/evidence/ac193334/golden-rubric.json", "frozen rubric referenced by both eval/l2 locks as `optional`"),
        ("worklog/evidence/ac193334/l2-corpus-v2-generator.mjs", "declared generator of the v2 corpus (lock note); a fixture's generator must be versioned with the lock"),
    ):
        p = ctx.resolve(rel)
        fp = ctx.fingerprint(p) if p.is_file() else None
        gi = ctx.git("check-ignore", "-q", rel)
        load_bearing.append({"path": rel, "exists": p.is_file(), "gitIgnored": bool(gi and gi[0] == 0), "sha256": fp.sha256 if fp else None, "bytes": fp.bytes if fp else None, "why": why})
    res.metrics["loadBearingIgnoredArtifacts"] = load_bearing
    for a in load_bearing:
        if a["exists"] and a["gitIgnored"]:
            res.findings.append(Finding(
                id=f"G7-A{len(res.findings)}", severity=WARN, status=WARN_S,
                title=f"Load-bearing artifact is gitignored: {a['path']}", file=a["path"],
                actual={"sha256": a["sha256"], "bytes": a["bytes"], "why": a["why"]},
                expected="A versioned pointer (content hash + storage location + fetch step) in a tracked manifest; the private session log itself may stay out of git.",
                owning_milestone="M2 eval track",
                recommendation="Record this sha256 in a tracked `eval/fixtures.manifest.json` with a retrieval note so a clean checkout can prove it has the same bytes.",
            ))
        elif not a["exists"]:
            res.findings.append(Finding(id=f"G7-A{len(res.findings)}", severity=WARN, status=WARN_S, title=f"Expected artifact absent: {a['path']}", file=a["path"], actual=a["why"], owning_milestone="M2 eval track"))

    # Dependency pinning
    pkg = json.loads(ctx.read_text("package.json") or "{}")
    dep_pins = {k: v for k, v in pkg.get("dependencies", {}).items()}
    exact = all(re.fullmatch(r"\d+\.\d+\.\d+(-[\w.]+)?", v) for v in dep_pins.values()) if dep_pins else True
    has_lock = ctx.exists("package-lock.json") and ctx.exists("uv.lock")
    res.metrics["dependencyPinning"] = {"dependencies": dep_pins, "exactVersions": exact, "lockfilesPresent": {"package-lock.json": ctx.exists("package-lock.json"), "uv.lock": ctx.exists("uv.lock")}}
    if not exact or not has_lock:
        res.findings.append(Finding(id=f"G7-P{len(res.findings)}", severity=WARN, status=WARN_S, title="Dependencies not exactly pinned or lockfile missing", file="package.json", actual=res.metrics["dependencyPinning"], owning_milestone="Immediate"))
    else:
        res.findings.append(Finding(id=f"G7-P{len(res.findings)}", severity=INFO, status=PASS, title="Runtime dependencies exactly pinned and both lockfiles present", file="package.json", actual=dep_pins))

    res.status = _worst(res.findings, default=PASS, required_only=True)
    return res


# --------------------------------------------------------------------------- #
# G8 — red capability (filled by seed_violations.py; aggregated here)         #
# --------------------------------------------------------------------------- #
def aggregate_red_capability(per_check: dict[str, dict[str, Any]]) -> CheckResult:
    """per_check: {checkId: {"flipped": bool, "mutation": str, "from": status, "to": status, "detail": ...}}"""
    res = CheckResult("G8", "Red capability: every gate flips on a seeded synthetic violation", REQUIRED, PASS)
    for cid, info in sorted(per_check.items()):
        flipped = bool(info.get("flipped"))
        res.findings.append(Finding(
            id=f"G8-{cid}", severity=REQUIRED, status=PASS if flipped else FAIL,
            title=f"{cid}: {info.get('mutation')}", expected=f"{cid} changes status when the seeded violation is present (and NOT_IMPLEMENTED never becomes PASS by absence).",
            actual={"from": info.get("from"), "to": info.get("to"), "flipped": flipped, "detail": info.get("detail")},
            owning_milestone="n/a (harness)",
        ))
    res.metrics["checksProven"] = len(per_check)
    res.status = _worst(res.findings, default=ERROR, required_only=True)
    return res


# --------------------------------------------------------------------------- #
# Runner                                                                      #
# --------------------------------------------------------------------------- #
CHECKS: dict[str, Callable[[Context], CheckResult]] = {
    "g1": check_placeholder_contract_docs,
    "g2": check_design_policy_drift,
    "g3": check_dsh_plugin_seam,
    "g4": check_public_api_hygiene,
    "g5": check_module_size_complexity,
    "g6": check_secret_session_literals,
    "g7": check_reproducibility,
}

STATUS_RANK = {ERROR: 0, FAIL: 1, NOT_IMPLEMENTED: 2, WARN_S: 3, INFO_S: 4, PASS: 5}
SEVERITY_RANK = {REQUIRED: 0, WARN: 1, INFO: 2}


def tree_fingerprint(manifest: dict[str, FileFingerprint]) -> str:
    h = hashlib.sha256()
    for k in sorted(manifest):
        h.update(f"{k}:{manifest[k].sha256}\n".encode())
    return h.hexdigest()


def run_all(root: Path, selected: list[str] | None = None, red_results: dict[str, Any] | None = None) -> dict[str, Any]:
    ctx = Context(root=root.resolve())
    started = _dt.datetime.now(tz=_dt.timezone.utc)
    results: list[CheckResult] = []
    for key, fn in CHECKS.items():
        if selected and key not in selected:
            continue
        try:
            results.append(fn(ctx))
        except Exception as e:  # a crashing check is reported, never swallowed
            cr = CheckResult(key.upper(), fn.__doc__.strip().splitlines()[0] if fn.__doc__ else key, REQUIRED, ERROR)
            cr.notes.append(f"{type(e).__name__}: {e}")
            results.append(cr)
    if red_results:
        results.append(aggregate_red_capability(red_results))
    # finalise manifest AFTER all reads
    snapshot_fp = tree_fingerprint(ctx.manifest)
    finished = _dt.datetime.now(tz=_dt.timezone.utc)
    register = build_register(results)
    return {
        "gatesVersion": GATES_VERSION,
        "snapshot": {
            "startedAt": started.isoformat(timespec="seconds"),
            "finishedAt": finished.isoformat(timespec="seconds"),
            "root": str(ctx.root),
            "treeFingerprintSha256": snapshot_fp,
            "filesInspected": len(ctx.manifest),
            "protectedPathsSkipped": sorted(set(ctx.protected_skipped)),
            "gitCommandsReadOnly": ctx.git_reads,
            "policy": "Single authoritative run. Each inspected file is read and hashed at most once; later reads decode the same cached bytes. M2 agents may edit src/ concurrently, so every observation is bound to this inspected-files fingerprint, not to a later live-tree state.",
        },
        "summary": summarize(results),
        "checks": [r.to_dict() for r in results],
        "register": register,
        "manifest": [fp.__dict__ for fp in sorted(ctx.manifest.values(), key=lambda f: f.path)],
    }


def summarize(results: list[CheckResult]) -> dict[str, Any]:
    by_status: dict[str, int] = {}
    required_fail = 0
    warn = 0
    for r in results:
        by_status[r.status] = by_status.get(r.status, 0) + 1
        for f in r.findings:
            if f.status == FAIL and f.severity == REQUIRED:
                required_fail += 1
            elif f.status == WARN_S:
                warn += 1
    return {
        "checksRun": len(results),
        "checksByStatus": by_status,
        "requiredFailures": required_fail,
        "warnObservations": warn,
        "promotionGate": "BLOCK" if any(r.status in (FAIL, ERROR) and r.severity == REQUIRED for r in results) else ("BLOCK (NOT_IMPLEMENTED seam)" if any(r.status == NOT_IMPLEMENTED for r in results) else "PASS"),
        "requiredBlockingChecks": [r.id for r in results if r.severity == REQUIRED and r.status in (FAIL, NOT_IMPLEMENTED, ERROR)],
        "warnOnlyChecks": [r.id for r in results if r.severity == WARN and r.findings],
    }


DEFAULT_CHECK_OWNERS = {
    "G1": "M2 hygiene", "G2": "M2 engine / eval as itemized", "G3": "M3 DSH plugin seam",
    "G4": "M3 packaging", "G5": "M3+ refactor (WARN only)", "G6": "Immediate (owner)",
    "G7": "M2 eval track / immediate as itemized", "G8": "n/a (harness)",
}


def build_register(results: list[CheckResult]) -> list[dict[str, Any]]:
    """Severity-ranked debt register across all findings (excluding PASS/INFO)."""
    items: list[dict[str, Any]] = []
    for r in results:
        for f in r.findings:
            if f.status in (PASS, INFO_S):
                continue
            items.append({
                "rank": None,
                "check": r.id,
                "findingId": f.id,
                "severity": f.severity,
                "status": f.status,
                "title": f.title,
                "file": f.file,
                "line": f.line,
                "evidence": f.evidence,
                "expected": f.expected,
                "actual": f.actual,
                "owningMilestone": f.owning_milestone or DEFAULT_CHECK_OWNERS.get(r.id),
                "recommendation": f.recommendation,
            })
    status_order = {ERROR: 0, FAIL: 1, NOT_IMPLEMENTED: 2, WARN_S: 3}
    items.sort(key=lambda it: (SEVERITY_RANK.get(it["severity"], 9), status_order.get(it["status"], 9), it["check"], it["findingId"]))
    for i, it in enumerate(items, 1):
        it["rank"] = i
    return items


# --------------------------------------------------------------------------- #
# Writers                                                                     #
# --------------------------------------------------------------------------- #
def _md_escape(v: Any) -> str:
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return s.replace("|", "\\|").replace("\n", " ")


def write_outputs(report: dict[str, Any], out_dir: Path) -> dict[str, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    results_p = out_dir / "debt-results.json"
    manifest_p = out_dir / "snapshot-manifest.json"
    md_p = out_dir / "debt-report.md"
    slim = {k: v for k, v in report.items() if k != "manifest"}
    results_p.write_text(json.dumps(slim, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    manifest_p.write_text(json.dumps({
        "snapshot": report["snapshot"],
        "files": report["manifest"],
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    md_p.write_text(render_markdown(report), encoding="utf-8")
    return {"results": results_p, "manifest": manifest_p, "report": md_p}


def render_markdown(report: dict[str, Any]) -> str:
    snap = report["snapshot"]
    s = report["summary"]
    L: list[str] = []
    L.append("# architecture-gates — debt report")
    L.append("")
    L.append(f"*Generated {snap['finishedAt']} by `experiments/architecture-gates/gates.py` v{report['gatesVersion']}. Static / runtime-inspection only; zero LLM calls; no git mutation; no credential file opened.*")
    L.append("")
    L.append("## Snapshot fingerprint")
    L.append("")
    L.append(f"- Root: `{snap['root']}`")
    L.append(f"- Window: {snap['startedAt']} → {snap['finishedAt']}")
    L.append(f"- Files inspected (hashed on first read): **{snap['filesInspected']}**")
    L.append(f"- Tree fingerprint (sha256 over sorted `path:sha256`): **`{snap['treeFingerprintSha256']}`**")
    L.append(f"- Protected paths skipped (never opened): {', '.join(f'`{p}`' for p in snap['protectedPathsSkipped']) or '—'}")
    L.append(f"- Git commands (read-only, whitelisted): {len(snap['gitCommandsReadOnly'])}")
    L.append(f"- {snap['policy']}")
    L.append("")
    L.append("## Verdict")
    L.append("")
    L.append(f"**Promotion gate: {s['promotionGate']}** — {s['checksRun']} checks; REQUIRED failures: {s['requiredFailures']}; WARN observations: {s['warnObservations']}.")
    L.append("")
    L.append("Checks by status: " + ", ".join(f"{k}={v}" for k, v in sorted(s['checksByStatus'].items())) + ".")
    L.append("")
    L.append(f"Required blocking checks: {', '.join(s['requiredBlockingChecks']) or 'none'}.  Warn-only (maintainability) checks with observations: {', '.join(s['warnOnlyChecks']) or 'none'}.")
    L.append("")
    L.append("## Severity-ranked debt register")
    L.append("")
    L.append("REQUIRED failures and NOT_IMPLEMENTED first, then WARN (maintainability / observability). PASS and INFO rows are in `debt-results.json`.")
    L.append("")
    L.append("| # | Sev | Status | Check | Item | Evidence (file:line) | Owning milestone |")
    L.append("|---:|---|---|---|---|---|---|")
    for it in report["register"]:
        loc = it["file"] or ""
        if it["line"]:
            loc += f":{it['line']}"
        L.append(f"| {it['rank']} | {it['severity']} | {it['status']} | {it['check']} | {_md_escape(it['title'])} | `{_md_escape(loc)}` | {_md_escape(it['owningMilestone'] or '—')} |")
    L.append("")
    L.append("## Check results")
    L.append("")
    for c in report["checks"]:
        L.append(f"### {c['id']} — {c['title']}  ")
        L.append(f"*severity `{c['severity']}` · status **{c['status']}**{(' · ' + '; '.join(c['notes'])) if c['notes'] else ''}*")
        L.append("")
        if not c["findings"]:
            L.append("_No findings._")
            L.append("")
            continue
        L.append("| Finding | Sev | Status | Title | File:line | Expected | Actual |")
        L.append("|---|---|---|---|---|---|---|")
        for f in c["findings"]:
            loc = (f["file"] or "") + (f":{f['line']}" if f["line"] else "")
            L.append(f"| {f['id']} | {f['severity']} | {f['status']} | {_md_escape(f['title'])} | `{_md_escape(loc)}` | {_md_escape(f['expected'] or '')} | {_md_escape(f['actual'] if f['actual'] is not None else f['evidence'] or '')} |")
        L.append("")
        if c["metrics"]:
            keys = [k for k in c["metrics"] if k not in ("perModule",) or c["id"] == "G5"]
            L.append("<details><summary>Metrics</summary>")
            L.append("")
            L.append("```json")
            L.append(json.dumps({k: c["metrics"][k] for k in keys}, ensure_ascii=False, indent=2))
            L.append("```")
            L.append("")
            L.append("</details>")
            L.append("")
    L.append("## Scope and non-interference")
    L.append("")
    L.append("- One snapshot only. A file that changes after this window, including files outside the checks, is not a defect in this report.")
    L.append("- This track wrote only `experiments/architecture-gates/**` and this gitignored evidence directory. No `src/`, `tests/`, `eval/`, `docs/`, design, root-config or M2 artifact was edited.")
    L.append("- Red-capability (G8) runs on a temporary copy with seeded synthetic violations; the live workspace is never seeded.")
    L.append("- `.env.doc-verify` (symlink to a protected credential file) is listed only by name; it was never read.")
    L.append("")
    return "\n".join(L) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=None, help="repo root (default: auto-detect from this file's location)")
    ap.add_argument("--out-dir", default=None, help="evidence directory (default: <root>/worklog/evidence/architecture-gates)")
    ap.add_argument("--checks", default=None, help="comma list: g1,g2,g3,g4,g5,g6,g7")
    ap.add_argument("--red-results", default=None, help="JSON file of red-capability results to embed as G8")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)
    here = Path(__file__).resolve()
    root = Path(args.root).resolve() if args.root else here.parents[2]
    out_dir = Path(args.out_dir).resolve() if args.out_dir else (root / "worklog/evidence/architecture-gates")
    selected = [c.strip().lower() for c in args.checks.split(",")] if args.checks else None
    red_payload = json.loads(Path(args.red_results).read_text(encoding="utf-8")) if args.red_results else None
    red = red_payload.get("checks", red_payload) if isinstance(red_payload, dict) else None
    report = run_all(root, selected=selected, red_results=red)
    paths = write_outputs(report, out_dir)
    if not args.quiet:
        s = report["summary"]
        print(f"snapshot {report['snapshot']['treeFingerprintSha256'][:16]}… over {report['snapshot']['filesInspected']} files")
        for c in report["checks"]:
            print(f"  {c['id']:>3}  {c['status']:<16} {c['title']}")
        print(f"gate: {s['promotionGate']}  (required failures={s['requiredFailures']}, warn={s['warnObservations']})")
        for k, p in paths.items():
            print(f"wrote {k}: {p}")
    return 0 if report["summary"]["promotionGate"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
