import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";

const privateIPv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) privateIPv4.addSubnet(address, prefix);

const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const reservedIPv6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  reservedIPv6.addSubnet(address, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !privateIPv4.check(address);
  return family === 6 && globalIPv6.check(address, "ipv6") && !reservedIPv6.check(address, "ipv6");
}

// Filter the addresses actually handed to the socket, including after a
// redirect. A separate preflight lookup would leave a DNS rebinding gap.
const dispatcher = new Agent({ connect: {
  lookup(host, options, callback) {
    lookup(host, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
        return callback(new HttpFailure("blocked upstream destination"), "", 0);
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  },
} });

export class HttpFailure extends Error {}

function checkedUrl(input: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(input, base); } catch { throw new HttpFailure("invalid upstream destination"); }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") ||
      (isIP(hostname) !== 0 && !isPublicAddress(hostname))) {
    throw new HttpFailure("blocked upstream destination");
  }
  return url;
}

export function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

export async function withDeadline<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new HttpFailure(`request or body read timed out after ${timeoutMs}ms`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const SAFE_REDIRECT_HEADERS = ["accept", "range"];

export const SENSITIVE_FIELD = /^(?:.*(?:key|token|secret|password|credential|signature|authorization|cookie|email)s?|sig|auth)$/i;

export async function fetchPublic(
  input: string, initial: RequestInit, signal: AbortSignal, httpsOrigins?: ReadonlySet<string>,
): Promise<Response> {
  const checkDestination = (value: string, base?: URL) => {
    const target = checkedUrl(value, base);
    if (httpsOrigins && (target.protocol !== "https:" || !httpsOrigins.has(target.origin))) {
      throw new HttpFailure("upstream destination outside the allowed HTTPS origins");
    }
    return target;
  };
  let url = checkDestination(input);
  let init = initial;
  const queryCredentials = new Set([...url.searchParams].filter(([key, value]) => value && SENSITIVE_FIELD.test(key)).map(([, value]) => value));
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      const options = { ...init, signal, redirect: "manual" as const, dispatcher };
      response = await fetch(url.href, options);
    } catch (error) {
      if (error instanceof Error && error.message === "OFFLINE_REPLAY_MISS") throw new HttpFailure("OFFLINE_REPLAY_MISS");
      if (error instanceof Error && error.cause instanceof HttpFailure) throw error.cause;
      throw new Error("upstream network request failed");
    }
    const location = response.headers.get("location");
    if (!REDIRECT_CODES.has(response.status) || !location) return response;
    discardBody(response);
    if (redirects === 4) throw new HttpFailure("upstream redirect limit exceeded");
    const next = checkDestination(location, url);
    if (url.protocol === "https:" && next.protocol !== "https:") throw new HttpFailure("blocked upstream destination downgrade");
    const method = init.method ?? "GET";
    const rewrite = (response.status === 303 && method !== "HEAD") ||
      ([301, 302].includes(response.status) && method === "POST");
    if (next.origin !== url.origin) {
      if ([...next.searchParams.values()].some(value => queryCredentials.has(value))) {
        throw new HttpFailure("blocked cross-origin credential redirect");
      }
      if (init.body && !rewrite) throw new HttpFailure("blocked cross-origin request body redirect");
      const headers = new Headers(init.headers);
      const safe = new Headers();
      for (const field of SAFE_REDIRECT_HEADERS) {
        const value = headers.get(field);
        if (value !== null) safe.set(field, value);
      }
      init = { method: rewrite ? "GET" : method, headers: safe };
    } else if (rewrite) {
      const headers = new Headers(init.headers);
      headers.delete("content-type");
      headers.delete("content-length");
      init = { method: "GET", headers };
    }
    url = next;
  }
}

export async function readBody(response: Response, maximum: number, signal: AbortSignal): Promise<Buffer> {
  const encoding = response.headers.get("content-encoding");
  const length = response.headers.get("content-length");
  const expected = (!encoding || encoding.toLowerCase() === "identity") && length !== null ? Number(length) : null;
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0 || expected > maximum)) {
    discardBody(response);
    throw new HttpFailure("response body exceeded the size limit or has an invalid length");
  }
  if (!response.body) {
    if (expected) throw new HttpFailure("upstream response body is incomplete");
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw new HttpFailure("response body exceeded the size limit");
      chunks.push(value);
    }
    signal.throwIfAborted();
    if (expected !== null && total !== expected) throw new HttpFailure("upstream response body is incomplete");
    return Buffer.concat(chunks, total);
  } catch (error) {
    cancel();
    if (error instanceof HttpFailure) throw error;
    throw new HttpFailure("upstream response body is incomplete");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export function byteLimit(value: string | undefined, fallback: number, ceiling = fallback): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : fallback;
}
