"""Layering gate (project skeleton + TypeScript core/plugin DAG): no import may point
against the allowed direction.

Enforces both the Python skeleton layering table and the TypeScript acyclic DAG:
  types <- projection <- categories <- {memory, jev} <- pipeline <- facade <- dsh-plugin
"""
from __future__ import annotations

import ast
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

# ---------------------------------------------------------------------------
# Python layering gate (project skeleton)
# ---------------------------------------------------------------------------

PACKAGES = {
    "app": (ROOT / "src", None),
}
LAYER_OF: dict[str, str] = {}
MAY_IMPORT: dict[str, set[str]] = {}


def layer(module: str, package: str | None = None) -> str:
    if module in LAYER_OF:
        return LAYER_OF[module]
    if package is not None and PACKAGES.get(package, (None, None))[1] is not None:
        return PACKAGES[package][1]
    return "app"


def module_name(package: str, dotted: list[str]) -> str:
    if dotted:
        return dotted[0]
    return "__init__" if package == "app" else package


def internal_imports(source: str, package: str) -> set[str]:
    found: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.ImportFrom):
            if node.level == 1 and node.module:
                found.add(module_name(package, node.module.split(".")))
            elif node.level == 1:
                found.update(alias.name for alias in node.names)
            elif node.module and node.module.split(".")[0] in PACKAGES:
                parts = node.module.split(".")
                if len(parts) == 1:
                    directory = PACKAGES[parts[0]][0]
                    found.update(
                        alias.name
                        if (directory / f"{alias.name}.py").is_file()
                        else module_name(parts[0], [])
                        for alias in node.names
                    )
                else:
                    found.add(module_name(parts[0], parts[1:]))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                parts = alias.name.split(".")
                if parts[0] in PACKAGES:
                    found.add(module_name(parts[0], parts[1:]))
    return found


def import_graph() -> dict[str, tuple[str, set[str]]]:
    """Module -> (its package, its imports). The package carries the layer fallback."""
    graph: dict[str, tuple[str, set[str]]] = {}
    for package, (directory, _) in PACKAGES.items():
        if not directory.is_dir():
            continue
        for path in sorted(directory.rglob("*.py")):
            name = package if path.stem == "__init__" else path.stem
            graph[name] = (package, internal_imports(path.read_text(), package))
    return graph


def violations(graph: dict[str, tuple[str, set[str]]]) -> list[tuple[str, str]]:
    bad = []
    for module, (package, imports) in graph.items():
        for target in imports:
            if target not in graph:
                continue
            target_package = graph[target][0]
            allowed = MAY_IMPORT.get(layer(module, package), {layer(module, package)}) | {
                layer(module, package)
            }
            if layer(target, target_package) not in allowed:
                bad.append((module, target))
    return sorted(bad)


def test_tree_respects_the_layer_table():
    assert violations(import_graph()) == []


def test_parser_reads_every_import_form(monkeypatch, tmp_path):
    """Runs against a synthetic package, so renaming the project's real package
    cannot break the parser tests."""
    synthetic = tmp_path / "syn"
    synthetic.mkdir()
    (synthetic / "surf.py").write_text("X = 1\n", encoding="utf-8")
    monkeypatch.setattr(sys.modules[__name__], "PACKAGES", {"syn": (synthetic, None)})
    source = (
        "from .ir import X\nfrom . import machine\nimport syn.surf\n"
        "from syn.domains import y\nfrom numpy import z\nimport json\n"
    )
    assert internal_imports(source, "syn") == {"ir", "machine", "surf", "domains"}


def test_from_package_import_module_is_read_as_that_module(monkeypatch, tmp_path):
    """`from PKG import module` must not escape the gate as an import of the package."""
    synthetic = tmp_path / "syn"
    synthetic.mkdir()
    (synthetic / "example_two.py").write_text("X = 1\n", encoding="utf-8")
    monkeypatch.setattr(sys.modules[__name__], "PACKAGES", {"syn": (synthetic, None)})
    assert internal_imports("from syn import example_two, ATTRIBUTE\n", "syn") == {
        "example_two",
        "syn",
    }


def test_a_seeded_violation_is_caught(monkeypatch, tmp_path):
    """The gate is red-capable on every bootstrap: a synthetic two-layer project with
    one forbidden arrow must be reported, and the allowed arrow must not be."""
    core = tmp_path / "corep"
    web = tmp_path / "webp"
    core.mkdir()
    web.mkdir()
    (core / "values.py").write_text("V = 1\n", encoding="utf-8")
    (web / "page.py").write_text("from corep.values import V  # allowed\n", encoding="utf-8")
    (core / "greedy.py").write_text("from webp.page import P  # forbidden\n", encoding="utf-8")
    monkeypatch.setattr(
        sys.modules[__name__],
        "PACKAGES",
        {"corep": (core, "core"), "webp": (web, "web")},
    )
    monkeypatch.setattr(sys.modules[__name__], "LAYER_OF", {})
    monkeypatch.setattr(sys.modules[__name__], "MAY_IMPORT", {"web": {"core"}})
    graph = import_graph()
    assert violations(graph) == [("greedy", "page")]


# ---------------------------------------------------------------------------
# TypeScript acyclic DAG gate (`src/` submodules + `packages/dsh-plugin/`)
# ---------------------------------------------------------------------------

TS_MAY_IMPORT: dict[str, set[str]] = {
    "types": set(),
    "projection": {"types"},
    "categories": {"types", "projection"},
    "memory": {"types", "projection", "categories"},
    "jev": {"types", "projection", "categories"},
    "pipeline": {"types", "projection", "categories", "memory", "jev"},
    "facade": {"types", "projection", "categories", "memory", "jev", "pipeline"},
    "dsh-plugin": {"facade"},
}

TS_SPECIFIER_RE = re.compile(
    r"""(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']""",
    re.MULTILINE,
)
TS_BLOCK_COMMENT_RE = re.compile(r"/\*[\s\S]*?\*/")
TS_LINE_COMMENT_RE = re.compile(r"//[^\n]*")


def strip_ts_comments(source: str) -> str:
    return TS_LINE_COMMENT_RE.sub("", TS_BLOCK_COMMENT_RE.sub("", source))


def ts_layer_of(path: Path, root: Path = ROOT) -> str | None:
    rel = path.resolve().relative_to(root.resolve())
    parts = rel.parts
    if not parts:
        return None
    if parts[0] == "src":
        if len(parts) == 2:
            if parts[1] == "types.ts":
                return "types"
            if parts[1] == "index.ts":
                return "facade"
            return f"unknown-root:{parts[1]}"
        return parts[1]
    if len(parts) >= 3 and parts[0] == "packages" and parts[1] == "dsh-plugin" and parts[2] == "src":
        return "dsh-plugin"
    return None


def resolve_ts_import_layer(source_file: Path, specifier: str, root: Path = ROOT) -> str | None:
    if specifier == "onto-compact":
        return "facade"
    if specifier.startswith("onto-compact/"):
        sub = specifier[len("onto-compact/") :]
        return sub.split("/", 1)[0]
    if not specifier.startswith("."):
        return None
    base = (source_file.parent / specifier).resolve()
    candidates = [
        base.with_suffix(".ts") if base.suffix == ".js" else base,
        base.with_suffix(".ts"),
        base / "index.ts",
    ]
    target = next((c for c in candidates if c.is_file()), candidates[0])
    try:
        return ts_layer_of(target, root)
    except ValueError:
        return None


def ts_layer_violations(root: Path = ROOT) -> list[str]:
    bad: list[str] = []
    ts_roots = [root / "src", root / "packages" / "dsh-plugin" / "src"]
    for tree in ts_roots:
        if not tree.is_dir():
            continue
        for file_path in sorted(tree.rglob("*.ts")):
            src_layer = ts_layer_of(file_path, root)
            rel = file_path.resolve().relative_to(root.resolve()).as_posix()
            if src_layer not in TS_MAY_IMPORT:
                bad.append(f"{rel}: unrecognized layer {src_layer!r}")
                continue
            allowed = TS_MAY_IMPORT[src_layer] | {src_layer}
            cleaned = strip_ts_comments(file_path.read_text(encoding="utf-8"))
            for match in TS_SPECIFIER_RE.finditer(cleaned):
                spec = match.group(1)
                dst_layer = resolve_ts_import_layer(file_path, spec, root)
                if dst_layer is None:
                    continue
                if dst_layer not in allowed:
                    bad.append(
                        f"{rel} ({src_layer}) -> {spec} ({dst_layer}) violates TS_MAY_IMPORT"
                    )
    return sorted(bad)


def test_ts_layer_table_is_acyclic():
    """The declared TypeScript layer table itself must be a strict DAG."""
    visiting: set[str] = set()
    visited: set[str] = set()

    def dfs(node: str) -> None:
        assert node not in visiting, f"cycle in TS_MAY_IMPORT involving {node}"
        if node in visited:
            return
        visiting.add(node)
        for dep in TS_MAY_IMPORT.get(node, set()):
            dfs(dep)
        visiting.remove(node)
        visited.add(node)

    for layer_name in TS_MAY_IMPORT:
        dfs(layer_name)


def test_ts_tree_respects_acyclic_dag():
    """Every TypeScript file in `src/` and `packages/dsh-plugin/src/` obeys TS_MAY_IMPORT."""
    assert ts_layer_violations(ROOT) == []


def test_ts_layering_catches_seeded_violations(tmp_path):
    """Red-capable check: forbidden reverse imports and plugin facade bypasses are caught."""
    (tmp_path / "src" / "projection").mkdir(parents=True)
    (tmp_path / "src" / "memory").mkdir(parents=True)
    (tmp_path / "src" / "jev").mkdir(parents=True)
    (tmp_path / "packages" / "dsh-plugin" / "src").mkdir(parents=True)

    (tmp_path / "src" / "types.ts").write_text("export type X = string;\n", encoding="utf-8")
    (tmp_path / "src" / "index.ts").write_text(
        'export * from "./types.js";\n', encoding="utf-8"
    )
    # Allowed: projection -> types
    (tmp_path / "src" / "projection" / "ok.ts").write_text(
        'import type { X } from "../types.js";\nexport const a: X = "ok";\n',
        encoding="utf-8",
    )
    # Forbidden: projection -> jev
    (tmp_path / "src" / "projection" / "bad.ts").write_text(
        'import { foo } from "../jev/foo.js";\nexport const b = foo;\n',
        encoding="utf-8",
    )
    (tmp_path / "src" / "jev" / "foo.ts").write_text("export const foo = 1;\n", encoding="utf-8")
    # Forbidden: dsh-plugin bypassing facade into src/memory/
    (tmp_path / "src" / "memory" / "mem.ts").write_text("export const m = 1;\n", encoding="utf-8")
    (tmp_path / "packages" / "dsh-plugin" / "src" / "bypass.ts").write_text(
        'import { m } from "../../../src/memory/mem.js";\nexport const p = m;\n',
        encoding="utf-8",
    )
    # Allowed: dsh-plugin -> onto-compact facade
    (tmp_path / "packages" / "dsh-plugin" / "src" / "good.ts").write_text(
        'import type { X } from "onto-compact";\nexport const g: X = "ok";\n',
        encoding="utf-8",
    )

    bad = ts_layer_violations(tmp_path)
    assert len(bad) == 2
    assert any("src/projection/bad.ts (projection) -> ../jev/foo.js (jev)" in msg for msg in bad)
    assert any(
        "packages/dsh-plugin/src/bypass.ts (dsh-plugin) -> ../../../src/memory/mem.js (memory)" in msg
        for msg in bad
    )
