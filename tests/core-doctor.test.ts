import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function doctor(args: string[] = [], preload?: string) {
  const root = mkdtempSync(join(tmpdir(), "fedpipe-doctor-"));
  try {
    const options = preload ? ["--import", "data:text/javascript," + encodeURIComponent(preload)] : [];
    return spawnSync(process.execPath, [...options, "dist/server.js", "doctor", "--json", ...args], {
      env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", XDG_CACHE_HOME: root },
      encoding: "utf8",
      timeout: 8000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("doctor JSON exits nonzero when required environment variables are absent", () => {
  const output = doctor();
  expect(JSON.parse(output.stdout).report).toContainEqual(expect.objectContaining({ module: "fred", keyStatus: "missing" }));
  expect(output.status).toBe(1);
});

it("includes real probe outcomes in JSON without mixing in text status messages", () => {
  const output = doctor(["--live", "--fresh"], `
    globalThis.fetch = async () => { throw new Error("OFFLINE_REPLAY_MISS"); };
  `);
  expect(output.status).toBe(1);
  const report = JSON.parse(output.stdout);
  expect(report.live).toContainEqual(expect.objectContaining({ module: "fred", status: "skipped" }));
  expect(report.live).toContainEqual(expect.objectContaining({ status: "failed", tool: expect.any(String) }));
});
