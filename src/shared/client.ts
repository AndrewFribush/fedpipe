/**
 * Lightweight API client factory with caching, retry, and rate limiting.
 *
 * Instead of an abstract class with 7 virtual methods, this uses a config
 * object to create a client. Each module calls createClient() once.
 *
 * Features:
 *   - Disk-backed TTL cache (survives MCP server restarts)
 *   - Timeout (30s default)
 *   - Retry with exponential backoff (429, 502, 503, 504)
 *   - Token-bucket rate limiting
 *   - Auth via query param, header, or request body
 */

import { DiskCache, digest } from "./cache.js";
import { byteLimit, discardBody, fetchPublic, HttpFailure, readBody, SENSITIVE_FIELD, withDeadline } from "./http.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface ClientConfig {
  baseUrl: string;
  name: string;

  /** Auth configuration — how to attach credentials to requests */
  auth?: {
    /** Where to inject credentials: query string, request header, or POST body */
    type: "query" | "header" | "body";
    /**
     * Maps param/header names to env var names. Values are read from process.env at request time.
     * If the env var is unset, that param is silently omitted (graceful degradation).
     *
     * Examples:
     *   Single key:    envParams: { api_key: "FRED_API_KEY" }
     *   Key + email:   envParams: { key: "AQS_API_KEY", email: "AQS_EMAIL" }
     *   Bearer token:  envParams: { Authorization: "HUD_USER_TOKEN" }  (with prefix: "Bearer ")
     */
    envParams: Record<string, string>;
    /** Static params included on every authenticated request (e.g. { file_type: "json" } for FRED) */
    extraParams?: Record<string, string>;
    /** For header auth: prefix prepended to the first envParams value (e.g. "Bearer ") */
    prefix?: string;
  };

  /** Rate limiting */
  rateLimit?: { perSecond: number; burst: number };

  /** Default headers on every request (e.g. User-Agent for SEC) */
  defaultHeaders?: Record<string, string>;

  /** Cache TTL in ms (default: 5 min). Government data often updates daily/weekly — set
   *  higher for infrequent data: 1 hour = 3_600_000, 1 day = 86_400_000. Set 0 to disable. */
  cacheTtlMs?: number;

  /** Timeout in ms (default: 30000) */
  timeoutMs?: number;

  /** Max retries for transient errors (429, 502, 503, 504). Default: 2.
   *  Increase for notoriously flaky upstream APIs (e.g. FBI CDE). */
  maxRetries?: number;

  /** Custom error detector — some APIs return 200 OK with errors in the body */
  checkError?: (data: unknown) => string | null;

  /** Accept a documented 204 as null and require an array or data-array envelope for JSON. */
  emptyBodyAsNull?: boolean;
  /** Optional endpoint contract. Checked before caching a successful response. */
  validateResponse?: (data: unknown, path: string) => boolean;
  /** Return null for an endpoint's verified JSON 404 response for an absent resource. */
  isMissingResource?: (data: unknown, path: string) => boolean;
  /** Metadata for upstream responses. Raw query strings, headers and request bodies are excluded. */
  onResponse?: (record: { origin: string; method: string; status: number; fetchedAt: string; sha256: string }) => void;
}

/** Param values: string, number, string[] (for repeated keys like facets[series][]), or undefined to skip */
export type ParamValue = string | number | string[] | undefined;
export type Params = Record<string, ParamValue>;

/**
 * Shorthand for building query param objects. Drops `undefined`, `null`, and `""`.
 * Booleans become `"true"`/`"false"`. Arrays pass through (for repeated keys like `facets[series][]`).
 *
 * @example
 *   const { fromDateTime, toDateTime } = opts;
 *   const params = qp({ limit: opts.limit ?? 20, fromDateTime, toDateTime });
 *
 *   // rename a key + set a default
 *   const params = qp({ limit: 50, p_zip: opts.zip, sort: opts.sort ?? "desc" });
 */
export function qp(
  obj: Record<string, string | number | boolean | string[] | undefined | null>,
): Params {
  const out: Params = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "boolean") { out[k] = String(v); continue; }
    out[k] = v;
  }
  return out;
}

export interface ApiClient {
  get<T = unknown>(path: string, params?: Params): Promise<T>;
  /** GET returning the raw response body as text (for non-JSON endpoints like USGS RDB). */
  getText(path: string, params?: Params): Promise<string>;
  post<T = unknown>(path: string, body?: Record<string, unknown>, params?: Params): Promise<T>;
  clearCache(): void;
}

// ─── Token Bucket Rate Limiter ───────────────────────────────────────
//
// Queue-based token bucket that guarantees:
//   - Correct rate limiting even under concurrent acquire() calls
//   - FIFO fairness: callers are served in the order they arrive
//   - No thundering-herd: a single drain loop releases waiters one at a time
//   - Batch release: if multiple tokens accumulated while sleeping, all
//     eligible waiters are released in one pass
//
// NOTE: "Token" here refers to the classic rate-limiting concept (permission
// slips for API calls), NOT LLM/AI tokens. The name follows the standard
// CS algorithm: https://en.wikipedia.org/wiki/Token_bucket

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly queue: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly max: number, private readonly rate: number) {
    this.tokens = max;
    this.lastRefill = Date.now();
  }

  /** Refill tokens based on elapsed time since the last refill. */
  private refill(): void {
    const now = Date.now();
    this.tokens = Math.min(
      this.max,
      this.tokens + ((now - this.lastRefill) / 1000) * this.rate,
    );
    this.lastRefill = now;
  }

  /** Wait until a token is available, respecting FIFO order. */
  async acquire(): Promise<void> {
    this.refill();

    // Fast path: token available and nobody queued ahead of us
    if (this.tokens >= 1 && this.queue.length === 0) {
      this.tokens -= 1;
      return;
    }

    // Slow path: join the queue and wait for the drain loop to release us
    return new Promise<void>(resolve => {
      this.queue.push(resolve);
      this.scheduleDrain();
    });
  }

  /** Number of callers currently waiting for a token. */
  get pending(): number {
    return this.queue.length;
  }

  /** Ensure a drain timer is running to release queued callers. */
  private scheduleDrain(): void {
    if (this.timer !== null) return;

    const drain = (): void => {
      this.timer = null;
      this.refill();

      // Release as many queued callers as tokens allow
      while (this.queue.length > 0 && this.tokens >= 1) {
        this.tokens -= 1;
        this.queue.shift()!();
      }

      // Reschedule if more waiters remain
      if (this.queue.length > 0) {
        const waitMs = Math.ceil(((1 - this.tokens) / this.rate) * 1000);
        this.timer = setTimeout(drain, Math.max(waitMs, 1));
      }
    };

    const waitMs = Math.ceil(((1 - this.tokens) / this.rate) * 1000);
    this.timer = setTimeout(drain, Math.max(waitMs, 1));
  }
}

// Each attempt has a total deadline across redirects, headers and the body.
const RETRYABLE = new Set([429, 502, 503, 504]);
const MAX_RETRY_WAIT_MS = 30_000;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

function retryDelay(header: string | null, attempt: number): number {
  if (header && /^\s*\d+\s*$/.test(header)) return Number(header) * 1000;
  const date = header ? Date.parse(header) : NaN;
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return Math.floor(1000 * 2 ** attempt * (0.5 + Math.random() * 0.5));
}

function hasSensitiveFields(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return false;
  if (depth === 32) return true;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = (value as Record<string, unknown>)[key];
    if (SENSITIVE_FIELD.test(key) && child != null || hasSensitiveFields(child, depth + 1)) return true;
  }
  return false;
}

function checkJsonEnvelope(data: unknown, expectDataArray: boolean): void {
  if (Array.isArray(data)) return;
  if (!data || typeof data !== "object" || Object.keys(data).length === 0) {
    throw new HttpFailure("unexpected upstream JSON shape");
  }
  const envelope = data as Record<string, unknown>;
  const error = envelope.error;
  if ((error && (typeof error !== "object" || Object.keys(error).length > 0)) ||
      (Array.isArray(envelope.errors) && envelope.errors.length > 0) ||
      envelope.success === false ||
      (typeof envelope.error_code === "number" && envelope.error_code >= 400)) {
    throw new HttpFailure("upstream API reported an error");
  }
  // DOL's opt-in means a 204 or a concrete row collection, according to its API contract.
  if (expectDataArray && !Array.isArray(envelope.data)) throw new HttpFailure("unexpected upstream JSON shape");
}

// ─── Client Factory ──────────────────────────────────────────────────

export function createClient(config: ClientConfig): ApiClient {
  const {
    baseUrl, name, auth, defaultHeaders = {},
    cacheTtlMs = 5 * 60 * 1000,
    timeoutMs = 30_000,
    maxRetries: configMaxRetries = 2,
    checkError,
    emptyBodyAsNull = false, validateResponse, isMissingResource, onResponse,
  } = config;

  const rl = config.rateLimit ?? { perSecond: 5, burst: 10 };
  const limiter = new TokenBucket(rl.burst, rl.perSecond);
  const cache = new DiskCache(cacheTtlMs, name);

  /** Resolve all env-backed auth params. Returns empty record if none are set. */
  function resolveAuthParams(): Record<string, string> {
    if (!auth) return {};
    const resolved: Record<string, string> = {};
    const entries = Object.entries(auth.envParams);
    for (let i = 0; i < entries.length; i++) {
      const [paramName, envVar] = entries[i];
      const val = process.env[envVar];
      if (!val) continue;
      // Apply prefix to the first entry only (e.g. "Bearer " for Authorization header)
      resolved[paramName] = (i === 0 && auth.prefix ? auth.prefix : "") + val;
    }
    return resolved;
  }

  /** True if all required auth credentials are available in env. */
  function hasAuth(): boolean {
    if (!auth) return false;
    return Object.values(auth.envParams).every((ev) => !!process.env[ev]);
  }

  function buildUrl(path: string, params?: Params): string {
    const parts: string[] = [];

    // Auth via query param
    if (auth?.type === "query") {
      for (const [k, v] of Object.entries(resolveAuthParams())) {
        parts.push(`${k}=${encodeURIComponent(v)}`);
      }
      if (auth.extraParams) {
        for (const [k, v] of Object.entries(auth.extraParams)) parts.push(`${k}=${encodeURIComponent(v)}`);
      }
    }

    // User params — supports string, number, and string[] (repeated keys)
    // Keys are NOT encoded — preserves bracket syntax like page[number], facets[series][]
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === "") continue;
        if (Array.isArray(v)) {
          for (const item of v) parts.push(`${k}=${encodeURIComponent(String(item))}`);
        } else {
          parts.push(`${k}=${encodeURIComponent(String(v))}`);
        }
      }
    }

    const p = path.startsWith("/") ? path : `/${path}`;
    const target = `${baseUrl}${p}`;
    return parts.length ? `${target}${target.includes("?") ? "&" : "?"}${parts.join("&")}` : target;
  }

  function buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...defaultHeaders, ...extra };
    if (auth?.type === "header") {
      Object.assign(h, resolveAuthParams());
    }
    return h;
  }

  async function request<T>(url: string, init: RequestInit = {}, responseType: "json" | "text" = "json"): Promise<T> {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    let target: URL;
    try { target = new URL(url); } catch { throw new Error(`${name}: invalid upstream destination`); }
    const body = typeof init.body === "string" ? init.body : "";
    const authenticated = !!auth && Object.keys(resolveAuthParams()).length > 0;
    const sensitive = authenticated || [...target.searchParams.keys(), ...headers.keys()].some(key => SENSITIVE_FIELD.test(key))
      || !!target.username || !!target.password || (headers.get("user-agent")?.includes("@") ?? false)
      || (!!body && hasSensitiveFields(JSON.parse(body)));
    const key = digest(JSON.stringify([url, method, [...headers.entries()], body, responseType]));
    const version = cache.version();
    const cached = cache.get(key, version);
    if (cached !== undefined) return cached as T;

    const maxRetries = Number.isInteger(configMaxRetries) ? Math.min(2, Math.max(0, configMaxRetries)) : 2;
    const maximum = byteLimit(process.env.FEDPIPE_MAX_BODY_BYTES, MAX_BODY_BYTES);
    for (let attempt = 0; ; attempt++) {
      await limiter.acquire();
      let delay = 0;
      try {
        const outcome = await withDeadline(timeoutMs, async signal => {
          const response = await fetchPublic(url, init, signal);
          const { status } = response;
          if (RETRYABLE.has(status) && attempt < maxRetries) {
            const wait = retryDelay(response.headers.get("retry-after"), attempt);
            if (wait <= MAX_RETRY_WAIT_MS) {
              discardBody(response);
              return { wait };
            }
          }
          if (!response.ok || status === 206) {
            let detail = status === 403 ? " (Access Denied)" : "";
            if (status === 404 && isMissingResource && responseType === "json") {
              try {
                const raw = await readBody(response, Math.min(maximum, 8192), signal);
                if (isMissingResource(JSON.parse(raw.toString("utf8")), target.pathname)) return { data: null };
              } catch { /* keep the HTTP error */ }
            } else if (status === 404 && name === "fda") {
              // openFDA uses this exact error envelope to signal a valid empty search.
              try {
                const raw = await readBody(response, Math.min(maximum, 8192), signal);
                const apiError = JSON.parse(raw.toString("utf8"))?.error;
                if (apiError?.code === "NOT_FOUND" && /^No matches found\.?$/i.test(apiError.message)) detail = " (NOT_FOUND)";
              } catch { /* keep the HTTP error */ }
            } else {
              discardBody(response);
            }
            if ([400, 401, 403].includes(status) && auth && !hasAuth()) {
              const vars = Object.values(auth.envParams).join(", ");
              throw new HttpFailure(`API key required (HTTP ${status}). Set ${vars} in the environment or MCP config.`);
            }
            throw new HttpFailure(`HTTP ${status}${detail}`);
          }

          const raw = await readBody(response, maximum, signal);
          const text = raw.toString("utf8");
          let data: unknown = text;
          if (responseType === "json") {
            if (status === 204 && emptyBodyAsNull && !text) {
              data = null;
            } else {
              try { data = JSON.parse(text); } catch {
                throw new HttpFailure(`HTTP ${status} but the body is not valid JSON (${raw.length} bytes)`);
              }
              checkJsonEnvelope(data, emptyBodyAsNull);
              if (checkError) {
                let reported: string | null;
                try { reported = checkError(data); } catch { throw new HttpFailure("unexpected upstream JSON shape"); }
                if (reported) throw new HttpFailure("upstream API reported an error");
              }
            }
          } else if (!text.trim()) {
            throw new HttpFailure("empty upstream response body");
          }
          if (validateResponse) {
            let valid = false;
            try { valid = validateResponse(data, target.pathname); } catch { /* reject an unrecognized shape */ }
            if (!valid) throw new HttpFailure("unexpected upstream response shape");
          }
          if (onResponse) {
            try {
              onResponse({ origin: target.origin, method, status, fetchedAt: new Date().toISOString(), sha256: digest(raw) });
            } catch {
              throw new HttpFailure("response provenance callback failed");
            }
          }
          return { data };
        });
        if ("data" in outcome) {
          const data = outcome.data;
          cache.set(key, version, data, !sensitive && !hasSensitiveFields(data));
          return data as T;
        }
        delay = outcome.wait!;
      } catch (error) {
        if (error instanceof HttpFailure || attempt >= maxRetries) {
          throw new Error(`${name}: ${error instanceof HttpFailure ? error.message : "upstream network request failed"}`);
        }
        delay = retryDelay(null, attempt);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  return {
    async get<T = unknown>(path: string, params?: Params): Promise<T> {
      const url = buildUrl(path, params);
      const headers = buildHeaders();
      return request<T>(url, Object.keys(headers).length ? { headers } : undefined);
    },

    async getText(path: string, params?: Params): Promise<string> {
      const url = buildUrl(path, params);
      const headers = buildHeaders();
      return request<string>(url, Object.keys(headers).length ? { headers } : undefined, "text");
    },

    async post<T = unknown>(
      path: string,
      body?: Record<string, unknown>,
      params?: Params,
    ): Promise<T> {
      const url = buildUrl(path, params);
      const headers = buildHeaders({ "Content-Type": "application/json" });

      // Auth via body (e.g. BLS)
      const finalBody = { ...body };
      if (auth?.type === "body") {
        const resolved = resolveAuthParams();
        if (Object.keys(resolved).length) {
          Object.assign(finalBody, resolved);
          if (auth.extraParams) Object.assign(finalBody, auth.extraParams);
        }
      }

      return request<T>(url, {
        method: "POST",
        headers,
        body: JSON.stringify(finalBody),
      });
    },

    clearCache() { cache.clear(); },
  };
}
