import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const directories: string[] = [];
function temporaryDirectory() {
  const path = mkdtempSync(join(tmpdir(), "fedpipe-fix1-"));
  directories.push(path);
  return path;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function mirror(fetchFixture: string, check: (root: string, log: string) => void) {
  const root = temporaryDirectory();
  mkdirSync(join(root, "scripts"));
  copyFileSync("scripts/fetch-api-docs.mjs", join(root, "scripts/fetch-api-docs.mjs"));
  symlinkSync(resolve("dist"), join(root, "dist"), "dir");
  const program = `import { randomUUID } from "node:crypto";
    import { readFileSync, readdirSync } from "node:fs";
    const warnings = [];
    console.warn = message => warnings.push(message);
    ${fetchFixture}
    await import("./scripts/fetch-api-docs.mjs");
    console.log(JSON.stringify(warnings));
  `;
  writeFileSync(join(root, "fixture.mjs"), program);
  const log = execFileSync(process.execPath, ["fixture.mjs"], {
    cwd: root, env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", XDG_CACHE_HOME: root }, encoding: "utf8",
  });
  check(root, log);
}

it("01 EIA mirror reports a 503 route and never publishes request diagnostics", () => {
  mirror(`
    const marker = randomUUID();
    process.env.EIA_API_KEY = marker;
    globalThis.fetch = async input => {
      const url = new URL(input);
      if (url.hostname !== "api.eia.gov") return new Response(null, { status: 404 });
      if (url.pathname === "/v2/") return Response.json({ response: { routes: [{ id: "electricity" }, { id: "total-energy" }] } });
      if (url.pathname === "/v2/electricity") return new Response(marker, { status: 503 });
      throw new Error("Provider diagnostic " + url);
    };
    process.on("exit", () => {
      const output = readdirSync("upstream-docs", { recursive: true })
        .filter(path => path.endsWith(".md")).map(path => readFileSync("upstream-docs/" + path, "utf8")).join("\\n");
      console.log("safe diagnostics:", !output.includes(marker) && !warnings.join().includes(marker));
    });
  `, (root, log) => {
    const page = readFileSync(join(root, "upstream-docs/eia/route-map-live.md"), "utf8");
    expect(log).toContain("safe diagnostics: true");
    expect(page).toMatch(/503.*\/v2\/electricity/);
    expect(page).toMatch(/total-energy/);
    expect(page.includes("?api_key=")).toBe(false);
  });
});

it("02 Docker uses the same loopback-only policy as the HTTP transport", async () => {
  const { startHttpTransport } = await import("../src/shared/transport.js");
  const { request } = await import("node:http");
  const dockerHost = readFileSync("Dockerfile", "utf8").match(/^ENV MCP_HOST=(\S+)$/m)?.[1];
  expect(dockerHost).toBe("127.0.0.1");
  await expect(startHttpTransport({} as never, { host: "0.0.0.0", port: 0 })).rejects.toThrow(/loopback/);
  const server = await startHttpTransport({} as never, { host: dockerHost, port: 0 });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
    const check = (headers: Record<string, string>) => new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: address.port, path: "/mcp", method: "OPTIONS", headers }, response => {
        response.resume();
        try {
          expect(response.statusCode).toBe(403);
          expect(response.headers["access-control-allow-origin"]).toBeUndefined();
          resolve();
        } catch (error) { reject(error); }
      });
      req.once("error", reject).end();
    });
    await check({ Host: "untrusted.example.test" });
    await check({ Origin: "https://untrusted.example.test" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("03 mirror follows approved redirects and skips off-origin links and redirect targets", () => {
  mirror(`
    const origin = "https://fred.stlouisfed.org";
    let blockedRequests = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname === "docs.example.test" || url.hostname === "127.0.0.1") blockedRequests++;
      if (url.origin !== origin) return new Response(null, { status: 404 });
      switch (url.pathname) {
        case "/docs/api/fred/":
          return new Response('<a href="valid.html"></a><a href="blocked.html"></a><a href="https://docs.example.test/docs/api/fred/foreign.html"></a>');
        case "/docs/api/fred/valid.html":
          return new Response(null, { status: 302, headers: { Location: "canonical.html" } });
        case "/docs/api/fred/canonical.html":
          if (options.redirect !== "manual" || !options.dispatcher) throw new Error("outbound policy not used");
          return new Response("FRED fixture", { headers: { "Content-Type": "text/plain" } });
        case "/docs/api/fred/blocked.html":
          return new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/" } });
        default: return new Response(null, { status: 404 });
      }
    };
    process.on("exit", () => console.log("blocked requests:", blockedRequests));
  `, (root, log) => {
    expect(log.includes("blocked requests: 0")).toBe(true);
    expect(readFileSync(join(root, "upstream-docs/fred/endpoint-valid.md"), "utf8")).toContain("FRED fixture");
    expect(readdirSync(join(root, "upstream-docs/fred")).filter(file => file.startsWith("endpoint-"))).toEqual(["endpoint-valid.md"]);
  });
});

it("04 auth-in-body keeps responses off disk and migrates the legacy cache", async () => {
  const { randomUUID } = await import("node:crypto");
  const { getSeriesData } = await import("../src/apis/bls/sdk.js");
  const { createClient } = await import("../src/shared/client.js");
  const { existsSync, statSync } = await import("node:fs");
  const root = temporaryDirectory();
  vi.stubEnv("XDG_CACHE_HOME", root);
  const marker = randomUUID();
  vi.stubEnv("BLS_API_KEY", marker);
  mkdirSync(join(root, "fedpipe"));
  writeFileSync(join(root, "fedpipe/cache.json"), "{}");
  const fetch = vi.fn(async (_url, init?: RequestInit) => {
    if (init?.method === "POST") {
      expect(String(init.body).includes(marker)).toBe(true);
      return Response.json({ status: "REQUEST_SUCCEEDED", Results: { series: [{ seriesID: "CUUR0000SA0", data: [] }] } });
    }
    return Response.json({ value: 1 });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(getSeriesData(["CUUR0000SA0"], { startYear: 2024, endYear: 2024 })).resolves.toBeDefined();
  expect(existsSync(join(root, "fedpipe/cache.json"))).toBe(false);
  await createClient({ baseUrl: "https://example.test", name: "fixture" }).get("/");
  const cache = join(root, "fedpipe/responses-v2");
  const files = readdirSync(cache, { recursive: true }).map(rel => join(cache, String(rel)))
    .filter(path => statSync(path).isFile());
  expect(files).toHaveLength(1);
  expect(statSync(files[0]).mode & 0o777).toBe(0o600);
  expect(readFileSync(files[0], "utf8").includes(marker)).toBe(false);
});

it("05 HTTP, JSON and API errors preserve safe status and the summary drops unsafe diagnostics", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createClient } = await import("../src/shared/client.js");
  const marker = randomUUID();
  vi.stubEnv("FIX1_AUTH", marker);
  const client = createClient({
    baseUrl: "https://example.test", name: "fixture", cacheTtlMs: 0, maxRetries: 0,
    auth: { type: "query", envParams: { api_key: "FIX1_AUTH" } },
  });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(marker, { status: 400 }))
    .mockResolvedValueOnce(new Response(marker))
    .mockResolvedValueOnce(Response.json({ error: marker })));
  for (const pattern of [/fixture: HTTP 400/, /fixture: HTTP 200.*not valid JSON/, /fixture: upstream API reported an error/]) {
    const result = client.get("/");
    await expect(result).rejects.toThrow(pattern);
    await expect(result).rejects.not.toThrow(marker);
  }
  const report = join(temporaryDirectory(), "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [{ assertionResults: [{
    title: "fixture_tool", status: "failed", ancestorTitles: ["fixture"],
    failureMessages: ["Error: fixture: HTTP 400 " + "upstream diagnostic"],
  }] }] }));
  const output = execFileSync(process.execPath, ["scripts/live-summary.mjs", report], { encoding: "utf8" });
  expect(output).toContain("HTTP 400");
  expect(output.includes("upstream diagnostic")).toBe(false);
});

it("06 rotating header authentication changes the cache scope", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createClient } = await import("../src/shared/client.js");
  vi.stubEnv("XDG_CACHE_HOME", temporaryDirectory());
  vi.stubEnv("FIX1_AUTH", randomUUID());
  let calls = 0;
  vi.stubGlobal("fetch", async () => Response.json({ page: ++calls }));
  const client = createClient({
    baseUrl: "https://example.test", name: "fixture",
    auth: { type: "header", envParams: { Authorization: "FIX1_AUTH" } },
  });
  expect(await client.get("/")).toEqual({ page: 1 });
  expect(await client.get("/")).toEqual({ page: 1 });
  vi.stubEnv("FIX1_AUTH", randomUUID());
  expect(await client.get("/")).toEqual({ page: 2 });
});

it("07 a stalled text body aborts, cancels, and releases its lock", async () => {
  const { createClient } = await import("../src/shared/client.js");
  const cancel = vi.fn();
  const stream = new ReadableStream({ cancel });
  let signal: AbortSignal | undefined;
  vi.stubGlobal("fetch", async (_url, options) => { signal = options.signal; return new Response(stream); });
  const client = createClient({ baseUrl: "https://example.test", name: "fixture", timeoutMs: 20, cacheTtlMs: 0 });
  await expect(client.getText("/")).rejects.toThrow(/timed out/);
  expect(signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
});

it("08 ZIP bounds inflation, aggregate expansion and directory entry count", async () => {
  const { unzipEntries } = await import("../src/shared/bulk.js");
  const { makeZip } = await import("./helpers/bulk-zip.js");
  const entry = { data: Buffer.alloc(40), deflate: true };
  const zip = makeZip([{ name: "a.csv", ...entry }, { name: "b.csv", ...entry }]);
  expect(unzipEntries(zip, undefined, 80).size).toBe(2);
  expect(() => unzipEntries(zip, undefined, 79)).toThrow(/limit/);
  const central = zip.readUInt32LE(zip.length - 6);
  const inconsistent = Buffer.from(zip);
  inconsistent.writeUInt32LE(1, central + 24);
  expect(() => unzipEntries(inconsistent)).toThrow(/deflated data|limit/);
  const excessive = makeZip(Array.from({ length: 10_001 }, (_, index) => ({
    name: String(index), data: Buffer.alloc(0),
  })));
  expect(() => unzipEntries(excessive, [])).toThrow(/entry count/);
});

it("09 code_mode caps actual tool stdout and includes the status and truncation notice", () => {
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { FastMCP } from "fastmcp";
    let execute;
    const original = FastMCP.prototype.addTool;
    FastMCP.prototype.addTool = function (tool) {
      if (tool.name === "code_mode") execute = tool.execute;
      return original.call(this, tool);
    };
    FastMCP.prototype.start = async () => {};
    globalThis.fetch = async () => Response.json({ document_number: "2024-00001", title: "Fixture", abstract: "a".repeat(52500) });
    await import("./dist/server.js");
    const result = await execute({ tool: "fr_document_detail", tool_args: { document_number: "2024-00001" },
      code: "console.log(JSON.parse(DATA).record.abstract)" }, { reportProgress: async () => {} });
    console.log(JSON.stringify({ length: result.length, capped: /truncated/i.test(result), hasStatus: /code-mode/.test(result) }));
  `], { env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", XDG_CACHE_HOME: temporaryDirectory() }, encoding: "utf8" });
  expect(JSON.parse(result)).toMatchObject({ length: expect.any(Number), capped: true, hasStatus: true });
  expect(JSON.parse(result).length).toBeLessThanOrEqual(48_000);
});

function workflow(file: string) {
  return readFileSync(`.github/workflows/${file}.yml`, "utf8");
}

it("10 release preparation rejects tags and published versions and targets only its branch and new tag", async () => {
  const { parse } = await import("yaml");
  const { spawnSync } = await import("node:child_process");
  const source = workflow("prepare-release");
  expect(source).toMatch(/show-ref .*refs\/tags/);
  expect(source).toMatch(/npm view fedpipe versions/);
  expect(source).toMatch(/git push --atomic .*HEAD:refs\/heads\/.*refs\/tags/);
  expect(source).not.toMatch(/git tag -f|git push .*--(?:force|tags)/);
  const root = temporaryDirectory();
  writeFileSync(join(root, "git"), '#!/bin/sh\n[ "$1 $2" = "tag --list" ] && printf "v2026.12.25\\n"\n', { mode: 0o700 });
  writeFileSync(join(root, "npm"), '#!/bin/sh\n[ "$*" = "view fedpipe versions --json" ] && printf \'["2026.12.24"]\\n\'\n', { mode: 0o700 });
  const step = parse(source).jobs.prepare.steps.find(step => step.id === "version").run;
  for (const version of ["2026.12.25", "2026.12.24", "2026.12.26"]) {
    const output = join(root, version);
    const run = spawnSync("bash", ["-e", "-c", step], {
      env: { PATH: `${root}:${process.env.PATH}`, GITHUB_OUTPUT: output, REQUESTED_VERSION: version }, encoding: "utf8",
    });
    if (version === "2026.12.26") {
      expect(run.status).toBe(0);
      expect(readFileSync(output, "utf8").trim()).toBe(`version=${version}`);
    } else {
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("requested version already exists");
    }
  }
});

it("11 smoke and Pages builds run without write privileges or agency credentials", async () => {
  const { parse } = await import("yaml");
  const smoke = parse(workflow("live-smoke"));
  const pages = parse(workflow("deploy-docs"));
  expect(smoke.permissions.contents).toBe("read");
  expect(smoke.jobs.live.env).toBeUndefined();
  expect(smoke.jobs.live.steps.find(step => step.id === "live").env.EIA_API_KEY).toBeDefined();
  expect(smoke.jobs["mirror-commit"].permissions).toEqual({ contents: "write" });
  expect(smoke.jobs["mirror-build"].steps.find(step => step.run?.includes("fetch-api-docs")).env.EIA_API_KEY).toBeDefined();
  expect(smoke.jobs["mirror-build"].permissions?.contents ?? smoke.permissions.contents).toBe("read");
  expect(pages.permissions).toEqual({ contents: "read" });
  expect(pages.jobs.deploy.permissions).toEqual({ pages: "write", "id-token": "write" });
  for (const job of [smoke.jobs.live, smoke.jobs["mirror-build"], pages.jobs.build]) {
    expect(job.steps.find(step => step.uses?.startsWith("actions/checkout@")).with["persist-credentials"]).toBe(false);
  }
});

it("12 all workflow actions are pinned to immutable commits", () => {
  const entries = ["ci", "deploy-docs", "live-smoke", "prepare-release", "publish"]
    .flatMap(file => [...workflow(file).matchAll(/^\s*(?:-\s*)?uses:\s+([^\s#]+)/gm)].map(match => match[1]));
  expect(entries.length).toBeGreaterThanOrEqual(16);
  for (const entry of entries) expect(entry).toMatch(/@[a-f0-9]{40}$/);
});

it("13 Node engine minimums match the runtime requirements and run in CI", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  expect(pkg.engines.node).toBe("^20.19.0 || >=22.12.0");
  expect(lock.packages[""].engines).toEqual(pkg.engines);
  expect(lock.packages["node_modules/yargs"].engines.node).toContain("^20.19.0 || ^22.12.0");
  expect(workflow("ci")).toMatch(/20\.19\.0.*22\.12\.0/);
});
