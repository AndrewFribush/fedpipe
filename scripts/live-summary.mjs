#!/usr/bin/env node
/**
 * Turn a vitest JSON report from the live smoke suite into a Markdown summary
 * (used for the GitHub Actions job summary). Usage: node scripts/live-summary.mjs live-results.json
 */
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? "live-results.json";
const report = JSON.parse(readFileSync(file, "utf8"));

function safeFailure(message = "") {
  const status = /\bHTTP ([1-5]\d\d)\b/.exec(message)?.[1];
  if (status) return `HTTP ${status}`;
  if (/timed out|timeout/i.test(message)) return "Request timeout";
  if (/unexpected.*shape|not valid JSON|parse error/i.test(message)) return "Unexpected response format";
  if (/network|DNS|fetch failed/i.test(message)) return "Network failure";
  return "Test failure";
}

if (process.argv.includes("--sanitize")) {
  const testResults = (report.testResults ?? []).map(result => ({
    assertionResults: (result.assertionResults ?? []).map(test => ({
      title: test.title,
      ancestorTitles: test.ancestorTitles,
      status: test.status,
      duration: test.duration,
      failureMessages: test.status === "failed" ? [safeFailure(test.failureMessages?.[0])] : [],
    })),
  }));
  console.log(JSON.stringify({ startTime: report.startTime, testResults }, null, 2));
  process.exit(0);
}

const rows = [];
for (const f of report.testResults ?? []) {
  for (const t of f.assertionResults ?? []) {
    const module = t.ancestorTitles?.[0] ?? "?";
    if (module === "args table covers every tool with required params") continue;
    const status = t.status === "passed" && t.title.includes("[expected to fail") ? "expected" : t.status;
    rows.push({ module, name: t.title, status, msg: safeFailure(t.failureMessages?.[0]) });
  }
}
const by = (s) => rows.filter((r) => r.status === s);
const passed = by("passed"), expected = by("expected"), failed = by("failed"), skipped = by("skipped").concat(by("pending"));
const modules = new Map();
for (const r of rows) {
  const m = modules.get(r.module) ?? { passed: 0, expected: 0, failed: 0, skipped: 0 };
  m[["passed", "expected", "failed"].includes(r.status) ? r.status : "skipped"]++;
  modules.set(r.module, m);
}
const skippedKeyed = new Set(rows.filter((r) => r.status !== "passed" && r.status !== "failed" && /skipped: set (\S+)/.test(r.name)).map((r) => r.name.match(/skipped: set ([^\]]+)/)[1]));

const out = [];
out.push(`## Live API smoke test (${new Date(report.startTime ?? Date.now()).toISOString().slice(0, 10)})`);
out.push("");
out.push(`**${passed.length} passed · ${expected.length} expected failures · ${failed.length} failed · ${skipped.length} skipped** (${rows.length} tool and resolver cases)`);
if (skippedKeyed.size) out.push(`Skipped for missing keys: ${[...skippedKeyed].join(", ")}`);
out.push("");
if (failed.length) {
  out.push("### Failures");
  out.push("| Module | Tool | Error |");
  out.push("|---|---|---|");
  for (const r of failed) out.push(`| ${r.module} | \`${r.name.replace(/ \[.*$/, "")}\` | ${r.msg.replace(/\|/g, "\\|").slice(0, 160)} |`);
  out.push("");
}
out.push("### By module");
out.push("| Module | Passed | Expected failure | Failed | Skipped |");
out.push("|---|---|---|---|---|");
for (const [m, c] of [...modules.entries()].sort()) out.push(`| ${m} | ${c.passed} | ${c.expected || ""} | ${c.failed || ""} | ${c.skipped || ""} |`);
console.log(out.join("\n"));
