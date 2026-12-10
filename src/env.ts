/**
 * Safe credential & transport bootstrap for TypeSafe JEV (`deepclause-sdk`).
 *
 * Supports custom reverse/egress proxy endpoints via `TYPESAFE_BASE_URL` (in env,
 * `.env.doc-verify`, or explicit `config.baseUrl`) so direct HTTP routing avoids
 * needing `HTTPS_PROXY`/`HTTP_PROXY`. Falls back to `HTTPS_PROXY`/`HTTP_PROXY` +
 * Node `http.setGlobalProxyFromEnv` only when no custom `baseUrl` is configured.
 * Never logs or returns secret values.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as http from "node:http";
import path from "node:path";

import { createJevJudgeBackend, type JudgeBackend } from "deepclause-sdk";

const ENV_FILE = ".env.doc-verify";
const PROXY_NAMES = ["HTTPS_PROXY", "HTTP_PROXY"] as const;

type ProxyFromEnv = (env?: NodeJS.ProcessEnv) => (() => void) | undefined;

function canonicalCheckoutRoot(root: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const candidate = line.slice("worktree ".length).trim();
        if (candidate.length > 0) return candidate;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveDocVerifyEnvPath(root: string): string | undefined {
  const local = path.join(root, ENV_FILE);
  if (existsSync(local)) return local;
  const canonical = canonicalCheckoutRoot(root);
  if (!canonical) return undefined;
  if (path.resolve(canonical) === path.resolve(root)) return undefined;
  const fallback = path.join(canonical, ENV_FILE);
  return existsSync(fallback) ? fallback : undefined;
}

function unquote(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

function dotenvValue(text: string, key: string): string | undefined {
  let found: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const separator = assignment.indexOf("=");
    if (separator <= 0) continue;
    const name = assignment.slice(0, separator).trim();
    if (name !== key) continue;
    found = unquote(assignment.slice(separator + 1).trim());
  }
  return found;
}

function processProxy(): string | undefined {
  for (const name of PROXY_NAMES) {
    const value = (process.env[name] ?? "").trim();
    if (value.length > 0) return value;
  }
  return undefined;
}

function fileProxy(text: string): string | undefined {
  for (const name of PROXY_NAMES) {
    const value = dotenvValue(text, name)?.trim();
    if (value && value.length > 0) return value;
  }
  return undefined;
}

function resolveProxyFromEnv(): ProxyFromEnv | undefined {
  const candidate = (http as typeof http & { setGlobalProxyFromEnv?: ProxyFromEnv })
    .setGlobalProxyFromEnv;
  return typeof candidate === "function" ? candidate : undefined;
}

/**
 * Load JEV credentials and optional transport settings from `.env.doc-verify` if not already set.
 * When a custom `baseUrl` (explicit or `TYPESAFE_BASE_URL`) is present, explicit HTTP(S)_PROXY
 * bootstrap is skipped so direct egress-proxy URLs are not hijacked through a forward proxy.
 * Returns `{ hasApiKey, hasBaseUrl, hasProxy }` without exposing any secret values.
 */
export function loadJevEnv(
  root: string,
  explicitBaseUrl?: string,
): {
  hasApiKey: boolean;
  hasBaseUrl: boolean;
  hasProxy: boolean;
} {
  const keyMissing = (process.env["TYPESAFE_API_KEY"] ?? "").trim().length === 0;
  const hasExplicitBaseUrl = (explicitBaseUrl ?? "").trim().length > 0;
  const baseUrlMissing =
    !hasExplicitBaseUrl && (process.env["TYPESAFE_BASE_URL"] ?? "").trim().length === 0;
  const proxyMissing = processProxy() === undefined;

  if (keyMissing || baseUrlMissing || proxyMissing) {
    const envPath = resolveDocVerifyEnvPath(root);
    if (envPath) {
      const text = readFileSync(envPath, "utf8");
      if (keyMissing) {
        const apiKey =
          dotenvValue(text, "TYPESAFE_API_KEY")?.trim() || dotenvValue(text, "API_KEY")?.trim();
        if (apiKey && apiKey.length > 0) {
          process.env["TYPESAFE_API_KEY"] = apiKey;
        }
      }
      if (baseUrlMissing) {
        const baseUrl = dotenvValue(text, "TYPESAFE_BASE_URL")?.trim();
        if (baseUrl && baseUrl.length > 0) {
          process.env["TYPESAFE_BASE_URL"] = baseUrl;
        }
      }
      const resolvedHasBaseUrl =
        hasExplicitBaseUrl || (process.env["TYPESAFE_BASE_URL"] ?? "").trim().length > 0;
      if (!resolvedHasBaseUrl && proxyMissing) {
        const proxy = fileProxy(text);
        if (proxy) {
          process.env["HTTPS_PROXY"] = proxy;
          process.env["HTTP_PROXY"] = proxy;
        }
      }
    }
  }

  const hasBaseUrl =
    hasExplicitBaseUrl || (process.env["TYPESAFE_BASE_URL"] ?? "").trim().length > 0;
  if (!hasBaseUrl) {
    const applyProxy = resolveProxyFromEnv();
    if (applyProxy && processProxy() !== undefined) {
      applyProxy(process.env);
    }
  }

  return {
    hasApiKey: (process.env["TYPESAFE_API_KEY"] ?? "").trim().length > 0,
    hasBaseUrl,
    hasProxy: !hasBaseUrl && processProxy() !== undefined,
  };
}

export interface CreateJevBackendConfig {
  root?: string;
  baseUrl?: string;
  /** Env var carrying the TypeSafe API key (default `TYPESAFE_API_KEY`). */
  apiKeyEnv?: string;
  model?: string;
  maxRetries?: number;
  timeoutMs?: number;
}

export function createConfiguredJevBackend(
  config: CreateJevBackendConfig = {},
): JudgeBackend | undefined {
  const root = config.root ?? process.cwd();
  const apiKeyEnv = (config.apiKeyEnv ?? "TYPESAFE_API_KEY").trim() || "TYPESAFE_API_KEY";
  if (apiKeyEnv === "TYPESAFE_API_KEY") {
    loadJevEnv(root, config.baseUrl);
  }
  const apiKey = (process.env[apiKeyEnv] ?? "").trim();
  if (apiKey.length === 0) return undefined;

  const rawBaseUrl = (config.baseUrl ?? process.env["TYPESAFE_BASE_URL"] ?? "").trim();
  let baseUrl: string | undefined;
  if (rawBaseUrl.length > 0) {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("TYPESAFE_BASE_URL must use http: or https:");
    }
    baseUrl = rawBaseUrl;
  }

  return createJevJudgeBackend({
    apiKey,
    model: config.model ?? "jev-1.13.0",
    maxRetries: config.maxRetries ?? 1,
    timeoutMs: config.timeoutMs ?? 30_000,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
}
