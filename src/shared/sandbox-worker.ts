import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";

const MAX_OUTPUT_BYTES = 256 * 1024;
const { data, script, timeout, maxOutputBytes } = workerData as {
  data: string; script: string; timeout: number; maxOutputBytes?: number;
};
const limit = maxOutputBytes === undefined ? MAX_OUTPUT_BYTES : Math.min(MAX_OUTPUT_BYTES, maxOutputBytes);
const deadline = Date.now() + timeout;
const runtime = (await getQuickJS()).newRuntime();
runtime.setMemoryLimit(64 * 1024 * 1024);
runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
const vm = runtime.newContext();
let outputBytes = 0;
let overflow = false;
const lines: string[] = [];

try {
  const input = vm.newString(data);
  vm.setProp(vm.global, "DATA", input);
  input.dispose();

  const write = vm.newFunction("write", (value, clipped) => {
    if (overflow) return;
    if (vm.typeof(value) !== "string") {
      overflow = true;
      return;
    }
    const line = vm.getString(value);
    const bytes = Buffer.byteLength(line);
    const remaining = limit - outputBytes - (lines.length ? 1 : 0);
    overflow = bytes > remaining || vm.getNumber(clipped) === 1;
    if (bytes <= remaining) lines.push(line);
    else if (remaining > 0 && maxOutputBytes !== undefined) {
      lines.push(new TextDecoder().decode(Buffer.from(line).subarray(0, remaining), { stream: true }));
    }
    outputBytes += bytes + (lines.length > 1 ? 1 : 0);
  });
  vm.setProp(vm.global, "__write", write);
  write.dispose();
  // Serialize in the bounded guest rather than walking arbitrary guest object
  // graphs on the host. Only a bounded string crosses the worker callback.
  const setup = vm.unwrapResult(vm.evalCode(`
    globalThis.console = ((write, stringify, stringifyPrimitive) => ({
      log(...args) {
        let line = "";
        for (let index = 0; index < args.length; index++) {
          const item = args[index];
          const text = typeof item === "string" ? item
            : item !== null && typeof item === "object" ? stringify(item) : stringifyPrimitive(item);
          const separator = index ? " " : "";
          if (line.length + separator.length + (text?.length ?? 0) > ${limit}) {
            return write((line + separator + (text ?? "").slice(0, ${limit} - line.length)).slice(0, ${limit}), 1);
          }
          line += separator + (text ?? "");
        }
        write(line, 0);
      }
    }))(globalThis.__write, JSON.stringify, String);
    delete globalThis.__write;
  `));
  setup.dispose();

  const result = vm.evalCode(script);
  if (result.error) {
    result.error.dispose();
    parentPort!.postMessage({ error: Date.now() >= deadline
      ? "Script exceeded the execution time limit."
      : "Script evaluation failed or exceeded the sandbox memory limit." });
  } else {
    result.value.dispose();
    parentPort!.postMessage(overflow && maxOutputBytes === undefined ? { error: "Script exceeded the sandbox output limit." }
      : { stdout: lines.join("\n").trimEnd(), truncated: overflow || undefined });
  }
} finally {
  vm.dispose();
  runtime.dispose();
}
