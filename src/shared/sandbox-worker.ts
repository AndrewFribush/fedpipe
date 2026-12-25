import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";

const MAX_OUTPUT_BYTES = 256 * 1024;
const { data, script, timeout } = workerData as { data: string; script: string; timeout: number };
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

  const write = vm.newFunction("write", value => {
    if (overflow) return;
    if (vm.typeof(value) !== "string") {
      overflow = true;
      return;
    }
    const line = vm.getString(value);
    outputBytes += Buffer.byteLength(line) + 1;
    if (outputBytes > MAX_OUTPUT_BYTES) overflow = true;
    else lines.push(line);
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
          if (line.length + (text?.length ?? 0) + 1 > ${MAX_OUTPUT_BYTES}) return write(null);
          line += (index ? " " : "") + (text ?? "");
        }
        write(line);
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
    parentPort!.postMessage(overflow ? { error: "Script exceeded the sandbox output limit." }
      : { stdout: lines.join("\n").trimEnd() });
  }
} finally {
  vm.dispose();
  runtime.dispose();
}
