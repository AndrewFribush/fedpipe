/** Run tool output processing in QuickJS WASM inside a time-bounded worker. */
import { Worker } from "node:worker_threads";

export interface SandboxResult {
  stdout: string;
  beforeBytes: number;
  afterBytes: number;
  reductionPct: number;
  truncated?: boolean;
  error?: string;
}

const MAX_DATA_BYTES = 10 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 64 * 1024;
const TIMEOUT_MS = 3000;
const MAX_WORKERS = 2;
let activeWorkers = 0;

export async function executeInSandbox(data: string, script: string, maxOutputBytes?: number): Promise<SandboxResult> {
  const beforeBytes = Buffer.byteLength(data);
  const failure = (error: string): SandboxResult => ({ stdout: "", beforeBytes, afterBytes: 0, reductionPct: 0, error });
  if (beforeBytes > MAX_DATA_BYTES) return failure("DATA too large: maximum is 10 MiB.");
  if (Buffer.byteLength(script) > MAX_SCRIPT_BYTES) return failure("Script too large: maximum is 64 KiB.");

  if (activeWorkers >= MAX_WORKERS) return failure("Sandbox is busy. Retry when an execution finishes.");

  const workerPath = import.meta.url.endsWith(".ts") ? "../../dist/shared/sandbox-worker.js" : "./sandbox-worker.js";
  activeWorkers++;
  try {
    return await new Promise<SandboxResult>(resolve => {
      const worker = new Worker(new URL(workerPath, import.meta.url), {
        workerData: { data, script, timeout: TIMEOUT_MS, maxOutputBytes },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      const timer = setTimeout(() => {
        void worker.terminate().then(() => resolve(failure("Script exceeded the execution time limit.")));
      }, TIMEOUT_MS);
      worker.once("message", (result: { stdout?: string; error?: string; truncated?: boolean }) => {
        clearTimeout(timer);
        if (result.error) {
          resolve(failure(result.error));
          return;
        }
        const stdout = result.stdout ?? "";
        const afterBytes = Buffer.byteLength(stdout);
        resolve({ stdout, beforeBytes, afterBytes, truncated: result.truncated,
          reductionPct: beforeBytes ? Math.max(0, (1 - afterBytes / beforeBytes) * 100) : 0 });
      });
      worker.once("error", () => {
        clearTimeout(timer);
        resolve(failure("Sandbox worker failed or exceeded its memory limit."));
      });
      worker.once("exit", code => {
        if (code === 0) {
          clearTimeout(timer);
          resolve(failure("Sandbox worker exited without a result."));
        }
      });
    });
  } finally {
    activeWorkers--;
  }
}
