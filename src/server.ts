#!/usr/bin/env node
/**
 * FastMCP server — auto-discovers API modules from src/apis/{name}/ folders.
 *
 * Each module folder exports: name, displayName, description, auth?, workflow?, tips?, domains, crossRef?, reference?, tools[]
 * This file auto-registers tools, generates resources + instructions, and adds clear_cache.
 *
 * Adding a new API = create an apis/{name}/ folder with sdk.ts, meta.ts, tools.ts, index.ts.
 * No wiring needed — the server discovers it automatically.
 *
 * Supports:
 *   - stdio transport (default, for VS Code / Claude Desktop / Cursor)
 *   - HTTP Stream transport (for web apps, remote access)
 *   - Selective module loading (load only what you need)
 *
 * Usage:
 *   node dist/server.js                                   # stdio (default)
 *   node dist/server.js --transport httpStream --port 8080 # HTTP on port 8080
 *   MODULES=fred,bls,treasury node dist/server.js         # load only 3 modules
 *   node dist/server.js --modules fred,bls,treasury       # same via CLI flag
 *   node dist/server.js --list-modules                    # list all modules grouped by domain and exit
 *   node dist/server.js --list                            # alias for --list-modules
 *   node dist/server.js --list-modules --json             # same, as JSON (for scripting)
 */

import "dotenv/config";
import { readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { FastMCP, type Tool, type InputPrompt } from "fastmcp";
import { z } from "zod";
import { buildInstructions } from "./server/instructions.js";
import { capToolOutput, editDistance } from "./server/hardening.js";
import { moduleToolParameters, registerResolvers } from "./server/resolvers.js";
import { buildAnalysisPrompts } from "./server/prompts.js";
import { executeInSandbox } from "./shared/sandbox.js";
import { DOMAINS, type ApiModule } from "./shared/types.js";
import { readFileSync } from "node:fs";

const PKG_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version as `${number}.${number}.${number}`;

const logger = {
  ...console,
  warn: (...args: unknown[]) => {
    // Some MCP clients (including some VS Code builds) don't report capabilities during init.
    // FastMCP emits a warning after a short retry loop; it's typically harmless for stdio.
    if (
      args.some(
        a =>
          typeof a === "string" &&
          a.includes("[FastMCP warning] could not infer client capabilities"),
      )
    ) {
      return;
    }
    console.warn(...(args as [unknown, ...unknown[]]));
  },
};

const MODULES: ApiModule[] = [];

// Auto-discover API modules from apis/ subdirectories
const __dirname = dirname(fileURLToPath(import.meta.url));
const apisDir = join(__dirname, "apis");
const apiDirs = readdirSync(apisDir, { withFileTypes: true })
  .filter(d => d.isDirectory())
  .map(d => d.name)
  .sort();

for (const dir of apiDirs) {
  try {
    const mod = await import(`./apis/${dir}/index.js`);
    MODULES.push(mod.default as ApiModule);
  } catch (err) {
    console.error(`Failed to load module "${dir}":`, (err as Error).message);
  }
}

// ─── CLI arg + env parsing ───────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };

  const transport = (get("--transport") ?? process.env.MCP_TRANSPORT ?? "stdio") as "stdio" | "httpStream";
  const port = Number(get("--port") ?? process.env.MCP_PORT ?? 8080);
  const modulesFilter = get("--modules") ?? process.env.MODULES;
  const listModules = args.includes("--list-modules") || args.includes("--list");
  const doctor = args.includes("doctor") || args.includes("--doctor");
  // Lazy discovery is the default: with 45 modules / 360+ tools, handing a
  // client every schema up front is the wrong trade. Naming modules
  // (--modules) means "I know what I need" — those register eagerly. --eager
  // registers all modules up front, for the rare client that ignores
  // tools/list_changed and so can't pick up load_modules mid-session.
  // (load_modules waits for the session to register before adding tools, so
  // the notification always lands — see its execute.)
  const eager = args.includes("--eager") || process.env.FEDPIPE_EAGER === "1" || process.env.FEDPIPE_LAZY === "0";
  const lazyRequested = args.includes("--lazy") || process.env.FEDPIPE_LAZY === "1";
  const lazy = lazyRequested || (!eager && !modulesFilter);

  return { transport, port, modulesFilter, listModules, doctor, lazy };
}

const { transport, port, modulesFilter, listModules, doctor, lazy } = parseArgs();

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(PKG_VERSION);
  process.exit(0);
}
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`fedpipe ${PKG_VERSION} — MCP server for U.S. government data APIs

Usage:
  fedpipe                          start the MCP server (stdio transport).
                                   Lazy by default: starts with the 7
                                   discovery tools; the client loads modules
                                   on demand via find_tools + load_modules
  fedpipe --transport httpStream --port 8080
  fedpipe --modules fred,census    pre-register the named modules (or a domain,
                                   e.g. --modules finance) eagerly; the rest of
                                   the catalog stays loadable via load_modules
  fedpipe --eager                  register all modules up front (recommended
                                   for Claude Code, whose deferred-tool index
                                   keeps this cheap — see the README)
  fedpipe --list-modules [--json]  list modules and their key requirements

  In every mode the index stays live: find_tools searches all tools and
  load_modules can register any module (by name, by domain, or ['all']).
  fedpipe doctor [--live] [--fresh] [--json]
                                   check key setup and API connectivity
  fedpipe --version

Env: API keys per module (see .env.example or 'fedpipe doctor').
Docs: https://github.com/AndrewFribush/fedpipe`);
  process.exit(0);
}

if (doctor) {
  const live = process.argv.includes("--live");
  const asJson = process.argv.includes("--json");
  if (asJson) {
    const report = MODULES.map(m => {
      const envVars = m.auth ? (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]) : [];
      const unset = envVars.filter(v => !process.env[v]);
      return {
        module: m.name,
        toolCount: m.tools.length,
        keyStatus: !envVars.length ? "not_required"
          : !unset.length ? "configured"
          : m.auth?.optional ? "optional_missing"
          : "missing",
        missingEnvVars: unset.length ? unset : undefined,
        signup: unset.length ? m.auth?.signup : undefined,
      };
    });
    console.log(JSON.stringify({ modules: report.length, tools: report.reduce((n, r) => n + r.toolCount, 0), report }, null, 2));
    process.exit(0);
  }
  const tty = process.stdout.isTTY ?? false;
  const green = (t: string) => (tty ? `\x1b[32m${t}\x1b[0m` : t);
  const red = (t: string) => (tty ? `\x1b[31m${t}\x1b[0m` : t);
  const dim = (t: string) => (tty ? `\x1b[2m${t}\x1b[0m` : t);

  console.log(`fedpipe doctor — ${MODULES.length} modules, ${MODULES.reduce((n, m) => n + m.tools.length, 0)} tools\n`);

  let keyless = 0, keyed = 0, missing = 0;
  const missingRows: string[] = [];
  for (const m of MODULES) {
    const envVars = m.auth ? (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]) : [];
    if (!envVars.length) { keyless++; continue; }
    const unset = envVars.filter(v => !process.env[v]);
    if (unset.length && m.auth?.optional) {
      keyless++; // works without a key; a key only raises the quota
      missingRows.push(`  ${dim("○")} ${m.name.padEnd(18)} works keyless ${dim(`(set ${unset.join(", ")} to raise quota — ${m.auth.signup})`)}`);
    } else if (unset.length) {
      missing++;
      missingRows.push(`  ${red("✗")} ${m.name.padEnd(18)} needs ${unset.join(", ")}${m.auth?.signup ? dim(`  → ${m.auth.signup}`) : ""}`);
    } else {
      keyed++;
    }
  }
  console.log(`${green("✓")} ${keyless} modules need no API key`);
  console.log(`${green("✓")} ${keyed} keyed modules have their keys set`);
  if (missingRows.length) {
    if (missing) console.log(`${red("✗")} ${missing} modules are missing required keys:`);
    for (const r of missingRows) console.log(r);
  }

  let liveFailures = 0;
  if (live) {
    if (process.argv.includes("--fresh")) {
      // True connectivity check: bypass the disk cache for these probes.
      for (const m of MODULES) {
        try { (await import(`./apis/${m.name}/sdk.js`) as { clearCache?: () => void }).clearCache?.(); } catch { /* no sdk cache */ }
      }
      console.log("\nLive connectivity — cache cleared, hitting the real APIs:");
    } else {
      console.log("\nLive connectivity (one no-argument tool per reachable module; may serve from cache — add --fresh to force network):");
    }
    const ctx: any = { log: { debug() {}, error() {}, info() {}, warn() {} } };
    for (const m of MODULES) {
      const envVars = m.auth ? (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]) : [];
      if (envVars.some(v => !process.env[v])) continue;
      const candidates = m.tools.filter(t => {
        const shape = (t.parameters as any)?.shape ?? {};
        return Object.values(shape).every((f: any) => {
          const tn = f?._def?.typeName ?? f?._def?.type;
          return tn === "ZodOptional" || tn === "optional" || tn === "ZodDefault" || tn === "default";
        });
      }).slice(0, 5);
      if (!candidates.length) { console.log(`  ${dim("–")} ${m.name.padEnd(18)} ${dim("(no argument-free tool to probe)")}`); continue; }
      let lastErr = "";
      let ok = false;
      for (const probe of candidates) {
        const t0 = Date.now();
        // Keep the probe cheap: ask for a single row when the tool paginates.
        const shape = (probe.parameters as any)?.shape ?? {};
        const limitKey = ["limit", "per_page", "page_size", "top", "pagesize", "rows", "length"].find(k => k in shape);
        const probeArgs = limitKey ? { [limitKey]: 1 } : {};
        try {
          const out = await Promise.race([
            probe.execute!(probeArgs, ctx),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout after 15s")), 15_000)),
          ]);
          // A guarded "provide a filter" empty is not a connectivity signal — try the next tool.
          if (typeof out === "string" && /"dataType":"empty"/.test(out) && /provide|filter|required/i.test(out)) {
            lastErr = `${probe.name}: needs filters`;
            continue;
          }
          console.log(`  ${green("✓")} ${m.name.padEnd(18)} ${probe.name} ${dim(`(${Date.now() - t0}ms)`)}`);
          ok = true;
          break;
        } catch (e: any) {
          lastErr = `${probe.name}: ${String(e?.message ?? e).slice(0, 90)}`;
          if (/provide|required|filter/i.test(lastErr)) continue;
          break;
        }
      }
      if (!ok) {
        // "needs filters" is a probe limitation, not a connectivity failure.
        if (/needs filters|provide|required/i.test(lastErr)) {
          console.log(`  ${dim("–")} ${m.name.padEnd(18)} ${dim(`(no probe-able tool: ${lastErr})`)}`);
        } else {
          liveFailures++;
          console.log(`  ${red("✗")} ${m.name.padEnd(18)} ${lastErr}`);
        }
      }
    }
  } else {
    console.log(dim("\nRun with --live to also ping each module's API."));
  }
  // Scriptable: non-zero when required keys are missing or live probes failed.
  process.exit(missing > 0 || liveFailures > 0 ? 1 : 0);
}

if (listModules) {
  const asJson = process.argv.includes("--json");

  if (asJson) {
    const output = MODULES.map(m => ({
      name: m.name,
      displayName: m.displayName,
      description: m.description,
      toolCount: m.tools.length,
      requiresApiKey: !!m.auth,
      envVars: m.auth ? (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]) : null,
      signupUrl: m.auth?.signup ?? null,
      domains: m.domains,
    }));
    console.log(JSON.stringify(output, null, 2));
    process.exit(0);
  }

  // Group by primary (first) domain, in canonical DOMAINS order
  const groups = new Map<string, ApiModule[]>(DOMAINS.map(d => [d, []]));
  for (const m of MODULES) {
    const key = m.domains[0] ?? "other";
    groups.get(key)?.push(m);
  }

  const maxNameLen = Math.max(...MODULES.map(m => m.name.length));
  const maxDisplayLen = Math.max(...MODULES.map(m => m.displayName.length));
  const maxToolsLen = Math.max(...MODULES.map(m => `${m.tools.length} tools`.length));

  for (const [domain, mods] of groups) {
    if (mods.length === 0) continue;
    console.log(`\n${domain.charAt(0).toUpperCase() + domain.slice(1)}`);
    for (const m of mods) {
      const toolsStr = `${m.tools.length} tools`.padEnd(maxToolsLen);
      const envVars = m.auth ? (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]) : null;
      const authNote = envVars ? `  [${envVars.join(", ")}]  ${m.auth!.signup}` : "";
      console.log(`  ${m.name.padEnd(maxNameLen)}  ${m.displayName.padEnd(maxDisplayLen)}  ${toolsStr}${authNote}`);
    }
  }
  console.log(`\n${MODULES.length} modules total.`);
  process.exit(0);
}

// ─── Selective module loading ────────────────────────────────────────

let activeModules = MODULES;

if (modulesFilter) {
  const wanted = new Set(modulesFilter.split(",").map(s => s.trim().toLowerCase()));
  // A token can name a module ("sec") or a whole domain ("finance") — the
  // latter preloads every module in that category.
  const domainSet = new Set(MODULES.flatMap(m => m.domains.map(d => d.toLowerCase())));
  activeModules = MODULES.filter(
    m => wanted.has(m.name.toLowerCase()) || m.domains.some(d => wanted.has(d.toLowerCase())),
  );

  if (activeModules.length === 0) {
    console.error(
      `No modules matched "${modulesFilter}". Available modules: ${MODULES.map(m => m.name).join(", ")}. ` +
        `Or a domain: ${[...domainSet].sort().join(", ")}.`,
    );
    process.exit(1);
  }

  // A typo'd name silently loading a partial server is worse than an error.
  const known = new Set(MODULES.map(m => m.name.toLowerCase()));
  const unknown = [...wanted].filter(w => !known.has(w) && !domainSet.has(w));
  for (const u of unknown) {
    const closest = MODULES
      .map(m => ({ n: m.name, d: editDistance(u, m.name.toLowerCase()) }))
      .sort((a, b) => a.d - b.d)[0];
    console.error(
      `WARNING: unknown module/domain "${u}" in --modules ignored${closest && closest.d <= 3 ? ` (did you mean "${closest.n}"?)` : ""}`,
    );
  }

  // "Preloaded", not "loaded" — the rest of the catalog stays discoverable via
  // find_tools and loadable via load_modules; --modules only picks what
  // registers up front.
  console.error(
    `Preloaded ${activeModules.length}/${MODULES.length} modules: ${activeModules.map(m => m.name).join(", ")}. ` +
      `The other ${MODULES.length - activeModules.length} stay loadable via load_modules.`,
  );
}

// ─── Startup validation ──────────────────────────────────────────────

for (const mod of activeModules) {
  if (mod.auth) {
    const vars = Array.isArray(mod.auth.envVar) ? mod.auth.envVar : [mod.auth.envVar];
    const missing = vars.filter(v => !process.env[v]);
    if (missing.length > 0) {
      // IMPORTANT: for MCP stdio transport, stdout must be reserved for JSON-RPC only.
      // VS Code treats stderr output as warnings; keep it minimal and only log actionable issues.
      console.warn(
        mod.auth.optional
          ? `\u26A0 ${mod.displayName}: works without ${missing.join(", ")}, but a free key raises the quota: ${mod.auth.signup}`
          : `\u26A0 ${mod.displayName}: ${missing.join(", ")} not set \u2014 tools will fail. Get key: ${mod.auth.signup}`,
      );
    }
  }
}

// ─── Server ──────────────────────────────────────────────────────────

const server = new FastMCP({
  name: "fedpipe",
  version: PKG_VERSION,
  logger,
  instructions: lazy
    ? `This server started in LAZY mode: only the discovery and cross-agency tools are registered ` +
      `(find_tools, resolve_entity, resolve_person, resolve_place, code_mode, clear_cache, load_modules). ` +
      `${activeModules.length} API modules (${activeModules.reduce((n, m) => n + m.tools.length, 0)} tools) are available but not yet loaded. ` +
      `Workflow: find_tools('your topic') to discover which module covers it, then load_modules(modules=['sec','fec']) ` +
      `to register those tools, then call them. The resolvers work immediately without loading anything.\n\n` +
      `Available modules: ${activeModules.map(m => `${m.name} (${m.displayName})`).join(", ")}.`
    : buildInstructions(activeModules) +
      (activeModules.length < MODULES.length
        ? `\n\nStarted with ${activeModules.length} of ${MODULES.length} modules pre-registered. ` +
          `The rest stay discoverable via find_tools and loadable via load_modules ` +
          `(by module name, by domain, or ['all']).`
        : ""),
});

// ─── Register all module tools + prompts ─────────────────────────────

/**
 * Default tool annotations applied to every module tool.
 *
 * All government data tools are read-only fetches against external APIs that
 * are safe to retry with identical args (data is published, not user-driven),
 * so they're idempotent and openWorld by default. Per-tool annotations
 * (e.g. `title`) are preserved via spread.
 */


// ─── Prompt argument completions ─────────────────────────────────────

const US_STATES = ["AL Alabama","AK Alaska","AZ Arizona","AR Arkansas","CA California","CO Colorado","CT Connecticut","DE Delaware","DC District of Columbia","FL Florida","GA Georgia","HI Hawaii","ID Idaho","IL Illinois","IN Indiana","IA Iowa","KS Kansas","KY Kentucky","LA Louisiana","ME Maine","MD Maryland","MA Massachusetts","MI Michigan","MN Minnesota","MS Mississippi","MO Missouri","MT Montana","NE Nebraska","NV Nevada","NH New Hampshire","NJ New Jersey","NM New Mexico","NY New York","NC North Carolina","ND North Dakota","OH Ohio","OK Oklahoma","OR Oregon","PA Pennsylvania","RI Rhode Island","SC South Carolina","SD South Dakota","TN Tennessee","TX Texas","UT Utah","VT Vermont","VA Virginia","WA Washington","WV West Virginia","WI Wisconsin","WY Wyoming"];

/** Attach state-name completion to any prompt argument named "state". */
function withCompletions(prompts: unknown[]): unknown[] {
  return (prompts as Array<{ arguments?: Array<{ name: string; complete?: unknown }> }>).map(pr => ({
    ...pr,
    arguments: pr.arguments?.map(a =>
      a.name === "state" && !a.complete
        ? {
            ...a,
            complete: async (value: string) => {
              const q = value.trim().toLowerCase();
              const starts = US_STATES.filter(s => s.toLowerCase().startsWith(q) || s.slice(3).toLowerCase().startsWith(q));
              const contains = US_STATES.filter(s => q && s.toLowerCase().includes(q) && !starts.includes(s));
              const values = [...starts, ...contains]
                .map(s => (q.length <= 2 && /^[a-z]{0,2}$/.test(q) ? s.slice(0, 2) : s.slice(3)))
                .slice(0, 20);
              return { values };
            },
          }
        : a),
  }));
}

const DEFAULT_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
  destructiveHint: false,
} as const;

/** Module names whose tools are registered with the MCP server right now. */
const registeredModules = new Set<string>();

function registerModuleTools(mod: ApiModule): void {
  if (registeredModules.has(mod.name)) return;
  registeredModules.add(mod.name);
  const annotated = mod.tools.map(t => ({
    ...t,
    execute: async (args: unknown, ctx: unknown) => {
      const out = await (t.execute as any)(args, ctx);
      return typeof out === "string" ? capToolOutput(out) : out;
    },
    parameters: moduleToolParameters(t.parameters),
    annotations: { ...DEFAULT_TOOL_ANNOTATIONS, ...(t.annotations ?? {}) },
  }));
  server.addTools(annotated as any);
  if (mod.prompts?.length) server.addPrompts(withCompletions(mod.prompts) as any);
}

// Lazy mode starts with only the server-level tools (find_tools, the
// resolvers, load_modules) so a client's context isn't flooded with 350+
// tool schemas up front; modules register on demand and fastmcp sends
// notifications/tools/list_changed so clients pick them up.
if (!lazy) for (const mod of activeModules) registerModuleTools(mod);

// ─── clear_cache tool ────────────────────────────────────────────────

registerResolvers(server, name => allToolMap.get(name));

server.addTool({
  name: "find_tools",
  description:
    "Search this server's " + String(MODULES.reduce((n, m) => n + m.tools.length, 0)) + " tools by keyword. " +
    "Matches tool names, descriptions, and module names; returns the best matches with their descriptions. " +
    "Use when you're unsure which tool covers a topic ('drought', 'insider trading', 'school lunch').",
  annotations: { title: "Find Tools", readOnlyHint: true, idempotentHint: true, openWorldHint: false, destructiveHint: false },
  parameters: z.object({
    query: z.string().describe("Topic or keyword(s): 'wildfire', 'mortgage rates', 'clinical trial results'"),
    limit: z.number().int().max(50).default(10).describe("Max matches (default 10)"),
  }),
  execute: async ({ query, limit }) => {
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return JSON.stringify({ summary: "Provide a search keyword.", dataType: "empty", data: null });
    const scored: Array<{ tool: string; module: string; description: string; score: number }> = [];
    // Server-level meta tools live outside modules — index them too.
    const metaTools = [
      { name: "resolve_entity", description: "Resolve a company across agencies: SEC identity, FEC PACs, lobbying, federal awards, Open Payments, FDA adverse events" },
      { name: "resolve_person", description: "Resolve a politician across agencies: FEC candidate identity and fundraising, congressional BioGuide identity" },
      { name: "resolve_place", description: "Resolve a U.S. place: Census FIPS/ucgid, demographics, QCEW wage area, FEMA disaster history" },
      { name: "code_mode", description: "Run a JavaScript processing script against any tool's output in a WASM sandbox to shrink large responses" },
      { name: "clear_cache", description: "Clear cached API responses to force fresh data" },
    ];
    for (const t of metaTools) {
      const hay = `${t.name} ${t.description}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (t.name.includes(tok)) score += 5;
        if (hay.includes(tok)) score += 1;
      }
      if (score > 0) scored.push({ tool: t.name, module: "(server)", description: t.description, score });
    }
    for (const mod of MODULES) {
      for (const t of mod.tools) {
        const name = t.name.toLowerCase();
        const desc = (t.description ?? "").toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (name.includes(tok)) score += 5;
          if (mod.name.toLowerCase().includes(tok)) score += 3;
          if (desc.includes(tok)) score += 1;
        }
        if (score > 0) {
          scored.push({ tool: t.name, module: mod.name, description: (t.description ?? "").split("\n")[0].slice(0, 160), score });
        }
      }
    }
    scored.sort((a, b) => b.score - a.score || a.tool.localeCompare(b.tool));
    const top = scored.slice(0, limit);
    if (!top.length) return JSON.stringify({ summary: `No tools match "${query}".`, dataType: "empty", data: null });
    // In lazy mode a match may belong to a module that isn't registered yet —
    // mark it and say how to load it, so the miss is self-service.
    const isLoaded = (m: string) => m === "(server)" || registeredModules.has(m);
    // A match may belong to a module that isn't registered yet — mark it and
    // say how to load it, so the miss is self-service in every start mode.
    const unloaded = [...new Set(top.map(r => r.module).filter(m => !isLoaded(m)))];
    return JSON.stringify({
      summary: `${scored.length} tool(s) match "${query}", showing ${top.length}` +
        (unloaded.length ? `. Not yet loaded: ${unloaded.join(", ")} — call load_modules(modules=[...]) to enable those tools` : ""),
      dataType: "list",
      data: { items: top.map(({ score: _s, ...r }) => ({ ...r, loaded: isLoaded(r.module) })), total: scored.length },
    });
  },
});

// ─── load_modules (lazy mode) ────────────────────────────────────────

// Always registered, in every start mode — the index has to stay reachable so
// the client can discover and pull in anything from the full catalog, whether
// the server booted lazy, eager, or with a --modules subset. It operates on
// MODULES (the whole catalog), not just what was pre-registered at startup.
{
  const allDomains = [...new Set(MODULES.flatMap(m => m.domains.map(d => d.toLowerCase())))].sort();
  server.addTool({
    name: "load_modules",
    description:
      "Register one or more API modules' tools into this session. Use find_tools to see which module " +
      "covers a topic, then load it here. Accepts module names (['sec','fec']), a domain to load a whole " +
      "category (['finance']), or ['all'] for everything. The full catalog stays loadable no matter how " +
      "the server was started. Modules: " + MODULES.map(m => m.name).join(", ") + ". " +
      "Domains: " + allDomains.join(", ") + ".",
    annotations: { title: "Load API Modules", readOnlyHint: false, idempotentHint: true, openWorldHint: false, destructiveHint: false },
    parameters: z.object({
      modules: z.array(z.string()).min(1).describe("Module names, a domain name to load a whole category, or ['all']"),
    }),
    execute: async ({ modules }) => {
      const wanted = modules.map(m => m.trim().toLowerCase());
      const byName = new Map(MODULES.map(m => [m.name.toLowerCase(), m]));
      const domainSet = new Set(allDomains);
      const resolveToken = (w: string): ApiModule[] => {
        if (byName.has(w)) return [byName.get(w)!];
        if (domainSet.has(w)) return MODULES.filter(m => m.domains.some(d => d.toLowerCase() === w));
        return [];
      };
      // Dedupe by module name so a domain + one of its members doesn't double-count.
      const toLoad = wanted.includes("all")
        ? MODULES
        : [...new Map(wanted.flatMap(resolveToken).map(m => [m.name, m])).values()];
      const unknown = wanted.filter(w => w !== "all" && resolveToken(w).length === 0);
      const suggestions = unknown.map(u => {
        const closest = MODULES
          .map(m => ({ n: m.name, d: editDistance(u, m.name.toLowerCase()) }))
          .sort((a, b) => a.d - b.d)[0];
        return closest && closest.d <= 3 ? `"${u}" (did you mean "${closest.n}"?)` : `"${u}"`;
      });
      // FastMCP pushes a stdio session into server.sessions only after the
      // initialize handshake finishes. A load_modules call can land before
      // that, so addTools' tools/list_changed would notify an empty session
      // list and the client would never see the new tools. Wait (briefly)
      // for the session to register so the notification actually reaches it.
      for (let i = 0; i < 60 && server.sessions.length === 0; i++) {
        await new Promise(r => setTimeout(r, 25));
      }

      const loaded: string[] = [];
      const already: string[] = [];
      for (const mod of toLoad) {
        (registeredModules.has(mod.name) ? already : loaded).push(`${mod.name} (${mod.tools.length} tools)`);
        registerModuleTools(mod);
      }
      const totalTools = MODULES.filter(m => registeredModules.has(m.name)).reduce((n, m) => n + m.tools.length, 0);
      return JSON.stringify({
        summary: (loaded.length ? `Loaded ${loaded.join(", ")}` : "Nothing new to load") +
          (already.length ? `; already loaded: ${already.join(", ")}` : "") +
          (suggestions.length ? `; unknown: ${suggestions.join(", ")}` : "") +
          `. ${registeredModules.size}/${MODULES.length} modules (${totalTools} tools) now active.` +
          (loaded.length ? " If the new tools aren't visible yet, request tools/list to refresh." : ""),
        dataType: "record",
        record: { loaded, alreadyLoaded: already, unknown: suggestions, registeredModules: [...registeredModules].sort() },
      });
    },
  });
}

server.addTool({
  name: "clear_cache",
  description: "Clear cached API responses to force fresh data on next query. " +
    "Specify a source name or omit to clear all.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  parameters: z.object({
    source: z.string().optional().describe(
      `Module name to clear: ${MODULES.map(m => m.name).join(", ")}. Omit for all.`
    ),
  }),
  execute: async ({ source }) => {
    const target = source?.toLowerCase();
    const cleared: string[] = [];
    for (const mod of MODULES) {
      if (target && mod.name.toLowerCase() !== target) continue;
      if (mod.clearCache) { mod.clearCache(); cleared.push(mod.name); }
    }
    return cleared.length
      ? `Cache cleared: ${cleared.join(", ")}. Next queries will fetch fresh data.`
      : source ? `Unknown source "${source}". Available: ${MODULES.map(m => m.name).join(", ")}` : "No caches to clear.";
  },
});

// ─── Cross-cutting analysis prompts ──────────────────────────────────

server.addPrompts(withCompletions(buildAnalysisPrompts(activeModules)) as any);

// ─── Code mode tool ──────────────────────────────────────────────────

/**
 * Tool-name alias map. Resolves old/legacy names to current canonical names
 * inside `code_mode` so cached client prompts and saved system messages keep
 * working after a tool rename. Empty today — populate when a tool is renamed.
 */
const TOOL_ALIASES: Record<string, string> = {
  // Example for future use:
  // "fda_search_events": "fda_drug_events",
};

// Build a lookup map of every tool in the catalog for code_mode + the
// resolvers to call — deliberately the full MODULES set, not just what's
// registered, so code_mode and resolve_* work without a prior load_modules.
const allToolMap = new Map<string, Tool<any, any>>();
for (const mod of MODULES) {
  for (const tool of mod.tools) {
    allToolMap.set(tool.name, tool);
  }
}

server.addTool({
  name: "code_mode",
  description:
    "Run a JavaScript processing script against any tool's output in a WASM sandbox.\n" +
    "Calls the specified tool first, then runs your script with the raw response as `DATA` (string).\n" +
    "Only your script's console.log() output enters context — typically 65-99% smaller.\n\n" +
    "USE THIS when you need specific fields, counts, or filters from a large response.\n" +
    "DO NOT use this when you need to read and interpret the full data for cross-referencing or analysis.\n\n" +
    "The script can: JSON.parse(DATA), use loops/map/filter/reduce, Math, string ops, console.log().\n" +
    "The script CANNOT: access files, network, Node.js APIs, or import modules.\n\n" +
    "Example — count serious reactions for a drug:\n" +
    "  tool='fda_drug_events', tool_args={\"search\":\"patient.drug.openfda.brand_name:aspirin\",\"limit\":100},\n" +
    "  code='const d=JSON.parse(DATA);const data=d.data||d;const items=data.items||data.results||[];' +\n" +
    "       'const counts={};items.forEach(r=>{const rxs=r.reactions||[];rxs.forEach(rx=>{counts[rx]=(counts[rx]||0)+1})});' +\n" +
    "       'Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,10).forEach(([k,v])=>console.log(k+\": \"+v))'",
  annotations: {
    title: "Code Mode: Process Tool Output",
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  parameters: z.object({
    tool: z.string().describe(
      "Name of the MCP tool to call (e.g. 'fda_drug_events', 'fred_series_data', 'congress_search_bills')"
    ),
    tool_args: z.record(z.string(), z.unknown()).optional().describe(
      "Arguments to pass to the tool, as a JSON object (e.g. {\"search\": \"serious:1\", \"limit\": 50})"
    ),
    code: z.string().describe(
      "JavaScript code to process the result. The tool's full response is available as DATA (string). " +
      "Use JSON.parse(DATA) to parse it. Use console.log() to produce output. " +
      "Only console.log output is returned — keep it concise."
    ),
  }),
  execute: async ({ tool: toolName, tool_args: toolArgs, code }, { reportProgress }) => {
    // Resolve any deprecated alias to the current canonical name
    const resolvedName = TOOL_ALIASES[toolName] ?? toolName;
    const toolFn = allToolMap.get(resolvedName)?.execute as ((args: Record<string, unknown>) => Promise<unknown>) | undefined;
    if (!toolFn) {
      const names = [...allToolMap.keys()];
      const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
      const closest = names
        .map(n => ({ n, d: editDistance(norm(toolName), norm(n)) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 5)
        .filter(x => x.d <= Math.max(3, toolName.length / 2))
        .map(x => x.n);
      return `Error: tool '${toolName}' not found.` +
        (closest.length ? ` Did you mean: ${closest.join(", ")}?` : "") +
        ` (${names.length} tools available — see tools/list.)`;
    }

    await reportProgress({ progress: 0, total: 2 });

    // Call the underlying tool
    let rawResult: string;
    try {
      const result = await toolFn(toolArgs ?? {});
      rawResult = typeof result === "string" ? result : JSON.stringify(result);
    } catch (err) {
      return `Error calling '${toolName}': ${(err as Error).message}`;
    }

    await reportProgress({ progress: 1, total: 2 });

    // Execute script in sandbox
    const { stdout, beforeBytes, afterBytes, reductionPct, error } =
      await executeInSandbox(rawResult, code);

    await reportProgress({ progress: 2, total: 2 });

    if (error) {
      // The sandbox reports interruption as raw engine internals — translate.
      const friendlyError = /"message":"interrupted"|InternalError.*interrupted/.test(String(error))
        ? "Script exceeded the execution time limit (infinite loop or unbounded work?). Keep scripts to simple parse/filter/aggregate passes over DATA."
        : error;
      const previewLen = Math.min(200, rawResult.length);
      const preview = rawResult.length > 200 ? rawResult.slice(0, 200) + "…" : rawResult;
      const argsJson = JSON.stringify(toolArgs ?? {});
      return (
        `Script error: ${friendlyError}\n\n` +
        `Called '${toolName}' with args ${argsJson} — returned ${(beforeBytes / 1024).toFixed(1)}KB. ` +
        `Fix the script and try again. The DATA variable contains the tool's raw response as a string.\n\n` +
        `DATA preview (first ${previewLen} chars):\n${preview}`
      );
    }

    const tag = `[code-mode: ${(beforeBytes / 1024).toFixed(1)}KB → ${(afterBytes / 1024).toFixed(1)}KB (${reductionPct.toFixed(1)}% reduction)]`;
    return stdout ? `${stdout}\n\n${tag}` : `(script produced no console.log output)\n${tag}`;
  },
});

// ─── Auto-generate resources ─────────────────────────────────────────

// Per-module reference data (lookup tables, dataset maps, docs links) as
// browsable resources — saves tool calls for things that never change.
for (const mod of activeModules) {
  if (!mod.reference || !Object.keys(mod.reference).length) continue;
  server.addResource({
    uri: `govdata://reference/${mod.name}`,
    name: `${mod.displayName} reference data`,
    description: `Lookup tables for the ${mod.name} module: ${Object.keys(mod.reference).join(", ")}`,
    mimeType: "application/json",
    load: async () => ({ text: JSON.stringify(mod.reference, null, 2) }),
  });
}

server.addResource({
  uri: "govdata://reference",
  name: "API Reference",
  mimeType: "text/markdown",
  load: async () => {
    const noKey = activeModules.filter(m => !m.auth);
    const withKey = activeModules.filter(m => m.auth);

    // Group keyed APIs by env var
    const keyGroups: Record<string, { envVar: string; signup: string; apis: string[] }> = {};
    for (const m of withKey) {
      const vars = Array.isArray(m.auth!.envVar) ? m.auth!.envVar : [m.auth!.envVar];
      for (const v of vars) {
        if (!keyGroups[v]) keyGroups[v] = { envVar: v, signup: m.auth!.signup, apis: [] };
        keyGroups[v].apis.push(m.displayName);
      }
    }

    // Check which keys are actually configured
    const configuredKeys = Object.keys(keyGroups).filter(k => !!process.env[k]);
    const missingKeys = Object.keys(keyGroups).filter(k => !process.env[k]);

    let md = `# US Government Open Data — API Reference\n\n`;
    md += `**${activeModules.length} APIs loaded** · ${noKey.length} require no key · ${configuredKeys.length}/${Object.keys(keyGroups).length} API keys configured\n\n`;

    // Status section
    if (missingKeys.length) {
      md += `## Missing API Keys\n\n`;
      md += `These APIs are loaded but will fail without keys:\n\n`;
      md += `| Key | APIs Affected | Get Key |\n|---|---|---|\n`;
      for (const k of missingKeys) {
        const g = keyGroups[k];
        md += `| \`${k}\` | ${g.apis.join(", ")} | [Sign up](${g.signup}) |\n`;
      }
      md += `\n`;
    }

    if (configuredKeys.length) {
      md += `## Configured API Keys\n\n`;
      for (const k of configuredKeys) {
        md += `- \`${k}\` → ${keyGroups[k].apis.join(", ")}\n`;
      }
      md += `\n`;
    }

    // Free APIs
    md += `## No Key Required (${noKey.length} APIs)\n\n`;
    md += noKey.map(m => `- **${m.displayName}** (${m.tools.length} tools) — ${m.description.split(".")[0]}.`).join("\n");
    md += `\n\n`;

    // All APIs with tools
    md += `## All APIs & Tools\n\n`;
    for (const m of activeModules) {
      const status = !m.auth ? "No key needed"
        : (Array.isArray(m.auth.envVar) ? m.auth.envVar : [m.auth.envVar]).every(v => !!process.env[v])
          ? "Key configured"
          : "Key missing";
      md += `### ${m.displayName} — ${status}\n\n`;
      md += `${m.tools.length} tools: ${m.tools.map(t => `\`${t.name}\``).join(", ")}\n\n`;
      if (m.workflow) md += `**Workflow:** ${m.workflow}\n\n`;
    }

    return { text: md };
  },
});

// ─── Start ───────────────────────────────────────────────────────────

if (transport === "httpStream") {
  server.start({
    transportType: "httpStream",
    httpStream: {
      port,
      // Bind to localhost only — prevents network exposure.
      // Set MCP_HOST=0.0.0.0 to allow external access (e.g. behind a reverse proxy).
      host: process.env.MCP_HOST ?? "127.0.0.1",
    },
  });
  const host = process.env.MCP_HOST ?? "127.0.0.1";
  console.error(`MCP server listening on http://${host}:${port}/mcp (HTTP Stream)`);
  console.error(`${activeModules.length} modules, ${activeModules.reduce((n, m) => n + m.tools.length, 0)} tools`);
} else {
  server.start({ transportType: "stdio" });
}
