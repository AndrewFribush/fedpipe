import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "../src/shared/client.js";
import { listResponse, tableResponse } from "../src/shared/response.js";

const directories: string[] = [];
const client = (options = {}) => createClient({
  baseUrl: "https://example.test", name: "core-test", cacheTtlMs: 0, maxRetries: 0, ...options,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("blocks redirects to local destinations before making a second request", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: "http://localhost/" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(client().get("/")).rejects.toThrow(/destination/i);
  expect(fetch).toHaveBeenCalledOnce();
});

it("bounds the streamed body and cancels the reader", async () => {
  vi.stubEnv("FEDPIPE_MAX_BODY_BYTES", "8");
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(9)); },
    cancel,
  })));
  await expect(client({ timeoutMs: 100 }).get("/")).rejects.toThrow(/exceeded/);
  expect(cancel).toHaveBeenCalledOnce();
});

it("waits for Retry-After and gives up when the delay exceeds the retry budget", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn()
    .mockImplementationOnce(async () => new Response(null, { status: 429, headers: { "Retry-After": "2" } }))
    .mockImplementationOnce(async () => new Response(null, { status: 429, headers: { "Retry-After": "86400" } }));
  vi.stubGlobal("fetch", fetch);
  const result = expect(client({ maxRetries: 2 }).get("/")).rejects.toThrow(/HTTP 429/);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps upstream text and request details out of errors and retry logs", async () => {
  vi.useFakeTimers();
  const diagnostic = "fixture-private-marker";
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetch = vi.fn()
    .mockRejectedValueOnce(new Error(diagnostic))
    .mockResolvedValueOnce(new Response(diagnostic, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  const request = client({ maxRetries: 1 }).get("/");
  const result = expect(request).rejects.toThrow(/HTTP 403/);
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  await expect(request).rejects.not.toThrow(diagnostic);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(diagnostic);
});

it("clears the persistent cache and another initialized client stops using the old entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "fedpipe-client-test-"));
  directories.push(root);
  vi.stubEnv("XDG_CACHE_HOME", root);
  vi.resetModules();
  const { createClient: firstFactory } = await import("../src/shared/client.js");
  const config = { baseUrl: "https://example.test", name: "clear-scope" };
  const fetch = vi.fn().mockImplementationOnce(async () => Response.json({ value: 1 }))
    .mockImplementation(async () => Response.json({ value: 2 }));
  vi.stubGlobal("fetch", fetch);
  const first = firstFactory(config);
  expect(await first.get("/")).toEqual({ value: 1 });
  vi.resetModules();
  const { createClient: secondFactory } = await import("../src/shared/client.js");
  const second = secondFactory(config);
  expect(await second.get("/")).toEqual({ value: 1 });
  first.clearCache();
  expect(await second.get("/")).toEqual({ value: 2 });
});

it("keeps raw request fields off disk and refuses a symlinked cache root", async () => {
  const root = mkdtempSync(join(tmpdir(), "fedpipe-cache-test-"));
  const outside = mkdtempSync(join(tmpdir(), "fedpipe-cache-outside-"));
  directories.push(root, outside);
  const marker = "fixture-private-marker";
  const diskFile = join(outside, "cache.json");
  writeFileSync(diskFile, JSON.stringify({ "path-test": {
    ["https://example.test/?filter=" + marker + "||json"]: {
      data: { value: 1 }, expires: Date.now() + 60000, lastAccess: Date.now(),
    },
  } }));
  symlinkSync(outside, join(root, "fedpipe"));
  vi.stubEnv("XDG_CACHE_HOME", root);
  vi.resetModules();
  const { createClient: factory } = await import("../src/shared/client.js");
  vi.stubGlobal("fetch", async () => Response.json({ value: 2 }));
  const c = factory({ baseUrl: "https://example.test", name: "path-test" });
  expect(await c.get("/", { filter: marker })).toEqual({ value: 2 });
  expect(readdirSync(outside)).toEqual(["cache.json"]);
  expect(readFileSync(diskFile, "utf8")).toContain(marker);
});

it("rejects blank successes and error envelopes while allowing explicit empty arrays", async () => {
  const fetch = vi.fn().mockImplementationOnce(async () => new Response("  "))
    .mockImplementationOnce(async () => Response.json({ error: "fixture-failure" }))
    .mockImplementationOnce(async () => Response.json([]));
  vi.stubGlobal("fetch", fetch);
  await expect(client({ emptyBodyAsNull: true }).get("/")).rejects.toThrow(/JSON|empty/);
  await expect(client().get("/")).rejects.toThrow(/upstream/i);
  await expect(client().get("/")).resolves.toEqual([]);
});

it("rejects inconsistent totals and non-array inputs before emitting an empty response", () => {
  expect(() => tableResponse("No records", { rows: [], total: 2 })).toThrow(/shape|rows/i);
  expect(() => listResponse("No records", { items: {} as never })).toThrow(/shape|items/i);
  expect(JSON.parse(listResponse("No records", { items: [] })).dataType).toBe("empty");
});

it("persists public data under opaque request identifiers and records only safe provenance", async () => {
  const root = mkdtempSync(join(tmpdir(), "fedpipe-provenance-"));
  directories.push(root);
  vi.stubEnv("XDG_CACHE_HOME", root);
  const marker = "fixture-private-marker";
  const report = vi.fn();
  vi.stubGlobal("fetch", async () => Response.json({ value: 2 }));
  const c = client({ cacheTtlMs: 30000, onResponse: report });
  expect(await c.post("/", { filter: marker }, { filter: marker })).toEqual({ value: 2 });
  expect(report).toHaveBeenCalledWith({
    origin: "https://example.test", method: "POST", status: 200,
    fetchedAt: expect.any(String), sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const cache = join(root, "fedpipe", "responses-v2");
  const scope = join(cache, readdirSync(cache)[0], "initial");
  const files = readdirSync(scope);
  expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  expect(readFileSync(join(scope, files[0]), "utf8")).not.toContain(marker);
});

it("refuses explicitly nonpublic address families and accepts global unicast addresses", async () => {
  const { isPublicAddress } = await import("../src/shared/http.js");
  for (const address of ["127.0.0.1", "192.168.1.1", "169.254.2.2", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1"]) {
    expect(isPublicAddress(address)).toBe(false);
  }
  expect(isPublicAddress("8.8.8.8")).toBe(true);
  expect(isPublicAddress("2606:4700::1")).toBe(true);
});

it("validates a known collection contract before recording or caching a successful response", async () => {
  const report = vi.fn();
  const fetch = vi.fn().mockImplementationOnce(async () => Response.json({ renamed: [] }))
    .mockImplementationOnce(async () => Response.json({ records: [] }));
  vi.stubGlobal("fetch", fetch);
  const c = client({ onResponse: report, validateResponse: data =>
    Array.isArray((data as { records?: unknown }).records),
  });
  await expect(c.get("/")).rejects.toThrow(/shape/);
  expect(report).not.toHaveBeenCalled();
  await expect(c.get("/")).resolves.toEqual({ records: [] });
  expect(report).toHaveBeenCalledOnce();
});

it("honors an HTTP-date Retry-After and stops after the third attempt", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
  const fetch = vi.fn()
    .mockImplementationOnce(async () => new Response(null, { status: 503, headers: {
      "Retry-After": "Fri, 25 Dec 2026 00:00:02 GMT",
    } }))
    .mockImplementation(async () => new Response(null, { status: 503, headers: { "Retry-After": "0" } }));
  vi.stubGlobal("fetch", fetch);
  const result = expect(client({ maxRetries: 99 }).get("/")).rejects.toThrow(/HTTP 503/);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2);
  await result;
  expect(fetch).toHaveBeenCalledTimes(3);
});
