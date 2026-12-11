import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createConfiguredJevBackend, loadJevEnv } from "../../src/jev/env.js";

const ENV_KEYS = [
  "TYPESAFE_API_KEY",
  "TYPESAFE_BASE_URL",
  "HTTPS_PROXY",
  "HTTP_PROXY",
] as const;

describe("env", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "onto-compact-env-"));
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads TYPESAFE_BASE_URL from .env.doc-verify and avoids activating HTTPS_PROXY", () => {
    writeFileSync(
      path.join(tmpDir, ".env.doc-verify"),
      [
        "API_KEY=test-only-placeholder",
        "TYPESAFE_BASE_URL=http://egress-proxy.local:5005",
        "HTTPS_PROXY=http://forward-proxy.local:7890",
      ].join("\n"),
      "utf8",
    );

    const status = loadJevEnv(tmpDir);
    expect(status.hasApiKey).toBe(true);
    expect(status.hasBaseUrl).toBe(true);
    expect(status.hasProxy).toBe(false);
    expect(process.env["TYPESAFE_BASE_URL"]).toBe("http://egress-proxy.local:5005");
    expect(process.env["HTTPS_PROXY"]).toBeUndefined();
    expect(process.env["HTTP_PROXY"]).toBeUndefined();

    const backend = createConfiguredJevBackend({ root: tmpDir });
    expect(backend).toBeDefined();
    expect(backend?.id).toBe("jev");
  });

  it("skips HTTPS_PROXY bootstrap when explicit config.baseUrl is provided", () => {
    writeFileSync(
      path.join(tmpDir, ".env.doc-verify"),
      [
        "API_KEY=test-only-placeholder",
        "HTTPS_PROXY=http://forward-proxy.local:7890",
      ].join("\n"),
      "utf8",
    );

    const status = loadJevEnv(tmpDir, "http://egress-proxy.local:5005");
    expect(status.hasApiKey).toBe(true);
    expect(status.hasBaseUrl).toBe(true);
    expect(status.hasProxy).toBe(false);
    expect(process.env["HTTPS_PROXY"]).toBeUndefined();
  });

  it("rejects non-http(s) baseUrl values", () => {
    process.env["TYPESAFE_API_KEY"] = "test-only-placeholder";
    expect(() =>
      createConfiguredJevBackend({ root: tmpDir, baseUrl: "ftp://egress-proxy.local:5005" }),
    ).toThrow("TYPESAFE_BASE_URL must use http: or https:");
  });
});
