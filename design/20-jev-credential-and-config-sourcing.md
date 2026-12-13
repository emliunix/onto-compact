# 20 — JEV Credential & Endpoint Sourcing via DSH Config and Credentials Seam

## Status

draft

## Goal

Move live-plugin TypeSafe JEV credential and endpoint sourcing in `onto-compact-dsh` off
the repository-local `.env.doc-verify` / `process.env` lookup and onto DeepSeek Harness's
native credentials (`@deepseek-ai/dsh-credentials`) and configuration (`cordis.patch.yml` /
settings) seams, so the plugin works reliably in any user workspace and supports key
rotation without process restarts.

## Problem statement

`OntoCompactEngine` currently constructs its TypeSafe JEV backend by calling core
`createConfiguredJevBackend({ root: process.cwd(), apiKeyEnv })` once in its constructor
(`packages/dsh-plugin/src/index.ts`). That helper (`src/jev/env.ts`) reads `process.env`
and falls back to `<cwd>/.env.doc-verify` (a symlink created inside the `onto-compact`
repository for local `doc-verify` and offline eval tooling).

This creates three live-deployment defects:

1. **Wrong credential home for a DSH plugin:** When DSH runs in arbitrary user workspaces
   (via `acp`, `dsh-tui`, or `web`), `<cwd>/.env.doc-verify` does not exist. Meanwhile,
   DSH already provides a first-class managed credential store (`$DSH_HOME/.credentials.yaml`)
   through `@deepseek-ai/dsh-credentials-local`, and the resolution seam
   `@deepseek-ai/dsh-credentials` (`ctx.credentials` / `resolveCredentialRef`), which
   `onto-compact-dsh` ignores completely.
2. **Stale constructor-time snapshot:** Resolving the key once in the constructor prevents
   key rotation through DSH's credential store from reaching subsequent compactions without
   a full profile restart, violating DSH's per-operation credential resolution model.
3. **Config-invisible secret and endpoint:** `jev.apiKeyEnv` is declared as a plain
   `z.string()` rather than DSH's `credential-ref` schema role, so DSH configuration UIs
   cannot recognize or edit it as a credential reference. Likewise, the custom JEV endpoint
   (`TYPESAFE_BASE_URL`) has no plugin config field and can only arrive out-of-band via
   environment variables or `.env.doc-verify`.

## Scope — what we touch

- `packages/dsh-plugin/` (`onto-compact-dsh` config schema, constructor, and `summarize()`
  JEV backend construction).
- `docs/modules/dsh-plugin/contract.md`, `docs/modules/dsh-plugin/properties.md`, and
  `docs/modules/dsh-plugin/verification.md`.
- `tests/dsh-plugin/` unit tests covering credential-ref resolution, precedence, hot
  rotation, and `jev.baseUrl` configuration.
- Out of scope: `src/jev/env.ts` `.env.doc-verify` bootstrap stays intact for offline CLI,
  replay, and repository `doc-verify` workflows; the core engine (`src/`) stays
  host-agnostic and never imports `@deepseek-ai/dsh-*`.

## Decision and rationale

1. **Use DSH's `dsh-credentials` seam in the live plugin:**
   - Declare `jev.apiKeyEnv` with schemastery's `credential-ref` role
     (`z.string().role("credential-ref").default("TYPESAFE_API_KEY")`), matching
     `@deepseek-ai/dsh-llm-deepseek-api-key`; `@deepseek-ai/dsh-llm-pi-ai` uses the same
     role without a default.
   - Resolve `jev.apiKeyEnv` through `credentialRef(...)` + `resolveCredentialRef(ctx, ref)`
     and validate with `normalizeApiKey(...)`. When `@deepseek-ai/dsh-credentials-local` is
     the mounted service, this honors its four-layer order (`$DSH_HOME/.credentials.yaml`
     `refs:` → launch environment → project `.env` → `$DSH_HOME/.env`); with no credentials
     service mounted, `resolveCredentialRef` falls back to the launch environment.
   - Resolve per compaction inside `summarize()` rather than caching a fixed backend in the
     constructor, so rotating a key in `$DSH_HOME/.credentials.yaml` takes effect on the
     next compaction without restarting DSH.
   - Preserve fail-closed behavior for `jev.mode: "typesafe"`: check credential presence at
     startup (via `credentialRefConfigured` / `resolveCredentialRef`) or fail loud when
     unconfigured, and never silently fall back to heuristic mode on missing/invalid keys.
2. **Source the JEV endpoint through DSH config first:**
   - Add an optional non-secret `jev.baseUrl` (`http:` / `https:` URL) field to the plugin's
     `jev` config object so profiles and settings configure custom JEV/Envoy endpoints
     declaratively (mirroring `baseURL` on LLM provider rows).
   - When `jev.baseUrl` is omitted, read `TYPESAFE_BASE_URL` from DSH's launch environment
     (`launchEnvironmentOf(ctx)` from `@deepseek-ai/dsh-launch-environment`) rather than
     scanning `<cwd>/.env.doc-verify`.
   - Include non-secret `jev.baseUrl` (never secret values) in the startup config snapshot
     (`onto-compact-config.json`) for fail-loud observability.
3. **Strict separation between live plugin and dev/eval bootstrap:**
   - The live plugin never reads `.env.doc-verify` and passes the resolved key and optional
     `baseUrl` explicitly to `createJevJudgeBackend` (or a pure core factory that accepts an
     explicit `apiKey` without filesystem `.env` discovery).

## Verification

- **Credential-store resolution & precedence (`tests/dsh-plugin/`):** A unit test mounting
  a stub `ctx.credentials` provider with `refs.TYPESAFE_API_KEY` set and no
  `process.env.TYPESAFE_API_KEY` or `.env.doc-verify` in `cwd` confirms `jev.mode: "typesafe"`
  resolves the stored key and constructs the JEV backend; removing the key from
  `ctx.credentials` causes `typesafe` mode to fail closed even if a `.env.doc-verify` file
  exists in `cwd`.
- **Per-operation key rotation (`tests/dsh-plugin/`):** A test rotating the value returned
  by `ctx.credentials.resolve` between two `summarize()` calls on the same `OntoCompactEngine`
  instance fails if the second compaction reuses the first key instead of the rotated key.
- **Config schema & `jev.baseUrl` validation (`tests/dsh-plugin/`):** Schema inspection
  confirms `jev.apiKeyEnv` carries the `credential-ref` role, `jev.baseUrl` accepts valid
  `http:`/`https:` URLs, rejects non-HTTP(S) schemes or unknown keys inside `jev`, and
  appears (with zero secrets) in `onto-compact-config.json`.
- **Boundary & build gates:** `npm run typecheck`, `npm --prefix packages/dsh-plugin run typecheck`,
  `npm test`, and `uv run --group test python -m pytest -q` (including `tests/test_layering.py`)
  pass, confirming `src/` introduces no `@deepseek-ai/*` import.
