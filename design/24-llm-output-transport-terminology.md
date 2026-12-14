# 24 — Unambiguous LLM output-transport terminology

## Status

reviewed

## Goal

Make the document spine distinguish serialized structured text from schema-guarded tool
output, and state which mechanism the current compaction pipeline actually uses.

## User inputs

> Add the disambiguation to our doc spine about typed output

This asks for a terminology correction between two transports: JSON/S-expression text that
is parsed afterward, and a dedicated output tool whose arguments are schema guarded.

> no need

This responds to the proposal to include validator and repair behavior. Those policies are
outside this design, as are retry rounds and a second converter agent.

## Problem statement

The spine uses “typed” for compaction outputs that are, at runtime, JSON text parsed into
TypeScript records. That conflates the type of the resulting record with the transport the
model used to emit it. A reader cannot tell whether “typed output” means machine-parsable
text or a schema-guarded output-tool call, and the current documents can therefore claim a
mechanism the adapter does not provide.

## Scope — what we touch

- `docs/principles.md`, `docs/tech-inventory.md`, `docs/architecture.md`, and `docs/index.md`.
- `docs/modules/pipeline/model.md`, `docs/modules/pipeline/contract.md`, and
  `docs/modules/dsh-plugin/model.md` for the current transport facts.
- A documentation regression check in `tests/test_canon_docs.py`.

Not touched: production code, output-tool migration, validation-repair loops, retry caps,
second converter agents, model routing, warm-prefix steering, JEV's typed question protocol,
or historical design prose. Historical uses of “typed knobs” are interpreted by the new
current-canon terminology rather than rewritten.

## Rationale

A TypeScript interface applied after parsing does not prove that the model called a tool.
Likewise, a prompt saying “return strict JSON” requests a text shape; it does not place a
schema guard on the response transport. Naming the transport separately from the resulting
record lets the architecture describe what exists without implying a mechanism that has not
been implemented.

The code evidence is direct: `parseSteeringKnobsResponse` accepts response text and extracts
a JSON object; Pass 0 and Pass 2 follow the same serialized-text pattern;
`LlmGenerateResponse` exposes `text` and no tool-call field; and the live adapter joins only
text blocks. The warm `T2-Steer` path therefore produces a parsed and clamped
`CompactionKnobs` record, not schema-guarded tool output.

## Model

1. **Serialized structured text.** The model emits JSON, S-expressions, or another
   machine-parsable representation in assistant text. Code parses it afterward and may
   construct a typed record. Prompt instructions and post-parse validation do not change the
   transport's name.
2. **Schema-guarded tool output.** The model invokes a dedicated output tool, and the tool or
   transport checks the invocation arguments against a schema. This is a different mechanism
   from a JSON-looking assistant message.
3. **“Typed output” without a transport qualifier is ambiguous** and must not be used in
   current canon. “Typed record” may describe the value constructed after parsing or tool
   validation; it does not describe the model's transport.
4. **JEV typed predicates are a separate protocol** and are not reclassified by this LLM
   authoring terminology.

## Decision

1. Add the two transport definitions to the engineering spine and require every current-canon
   description of LLM output to name the mechanism it means.
2. State the current fact plainly: warm `T2-Steer` and the downstream T3/T4 authoring passes
   use serialized structured text parsed into records; they do not use dedicated
   schema-guarded output tools today.
3. Make no architecture or repair-policy choice in this change. A future output-tool design
   must supersede the current-state paragraphs as part of its own implementation.
4. Add a documentation regression check so the distinction and the current-state claim cannot
   silently disappear.

## Verification

- **The spine preserves the distinction** (`uv run --group test python -m pytest -q
  tests/test_canon_docs.py`). A documentation test fails when either transport definition is
  absent, when unqualified “typed output” is presented as a mechanism, or when current
  `T2-Steer` is described as schema-guarded tool output. A seeded removal of the distinction
  must make the check fail.
- **The current-state claim remains attached to code evidence** (the same test plus review of
  `src/types.ts` and `packages/dsh-plugin/src/llm-adapter.ts`). The claim is false if the
  documents call the current text-only response surface a tool-call surface.
- **Document gates pass**: `node tools/doc-verify/run.mjs check --all` and
  `uv run --group test python -m pytest -q tests/test_canon_docs.py
  tests/test_spine_integrity.py`.
- **The edit stays terminological**: the diff contains no production-source change and no
  validator-feedback, retry-round, or second-agent policy.

## Review

Authored 2026-12-14 by the coordinating session on the owner's terminology directive. The
current-transport facts were reproduced against `src/pipeline/parsers.ts`,
`src/pipeline/orchestrator.ts`, `src/types.ts`, and
`packages/dsh-plugin/src/llm-adapter.ts`.
