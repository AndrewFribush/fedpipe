/**
 * Shared primitives for bulk-ingest modules — sources that publish large bulk
 * downloads instead of a query API (DOL Form 5500, FAA aircraft registry).
 *
 * The pattern: download the archive once, extract it with the built-in zlib
 * (no zip dependency), parse the delimited text, and index it into a local
 * SQLite database via the built-in `node:sqlite` (no native dependency).
 * Subsequent queries hit the local DB. Requires Node >= 22.13 for node:sqlite.
 */

import * as zlib from "node:zlib";
import { lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { cacheDirectory } from "./cache.js";
import { discardBody, fetchPublic, readBody, withDeadline } from "./http.js";

export function bulkCacheDir(subdir: string): string {
  return cacheDirectory(subdir);
}

// ─── node:sqlite (Node >= 22.13), loaded lazily ───────────────────────

export type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): any; all(...a: unknown[]): any[] };
  close(): void;
};

/** Open (or create) a SQLite database. Throws a clear message on Node < 22.13. */
export async function openSqlite(path: string, readOnly = false): Promise<SqliteDb> {
  let mod: { DatabaseSync: new (p: string, options: { readOnly: boolean }) => SqliteDb };
  try {
    mod = (await import("node:sqlite")) as unknown as { DatabaseSync: new (p: string, options: { readOnly: boolean }) => SqliteDb };
  } catch {
    throw new Error(
      "This bulk-ingest module needs Node's built-in SQLite (node:sqlite), available in Node >= 22.13. " +
      `You are on ${process.version}. Upgrade Node to use it.`,
    );
  }
  return new mod.DatabaseSync(path, { readOnly });
}

// ─── ZIP extraction via the central directory (multi-entry) ──────────

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/**
 * Extract entries from a ZIP buffer. Parses the End-Of-Central-Directory
 * record and the central directory, so it works for multi-entry archives and
 * entries written with a streaming data descriptor (where the local header's
 * sizes are zero). Pass `wanted` to extract only those filenames.
 *
 * Supports stored (0) and deflate (8) — the only methods these datasets use.
 */
const DEFAULT_UNZIP_BYTES = 384 * 1024 * 1024;
const DOWNLOAD_LIMIT = 128 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10_000;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ ((index & 1) ? 0xedb88320 : 0);
  return index;
});
const crc32 = zlib.crc32 ?? ((data: Buffer) => {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
});

export function unzipEntries(
  buf: Buffer,
  wanted?: string[] | ((name: string) => boolean),
  maxBytes = DEFAULT_UNZIP_BYTES,
): Map<string, Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_UNZIP_BYTES) {
    throw new Error("bulk: invalid unzip size limit");
  }
  if (buf.length > DOWNLOAD_LIMIT) throw new Error("bulk: compressed ZIP size limit exceeded");
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 0xffff; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("bulk: not a complete ZIP");
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error("bulk: ZIP entry count limit exceeded");
  const central = buf.readUInt32LE(eocd + 16);
  const centralEnd = central + buf.readUInt32LE(eocd + 12);
  if (centralEnd !== eocd || buf.readUInt32LE(eocd + 4) !== 0 ||
      count !== buf.readUInt16LE(eocd + 8)) throw new Error("bulk: invalid ZIP directory");
  const selected = Array.isArray(wanted) ? new Set(wanted) : undefined;
  const out = new Map<string, Buffer>();
  let offset = central;
  let remaining = maxBytes;
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > centralEnd || buf.readUInt32LE(offset) !== SIG_CENTRAL) {
      throw new Error("bulk: incomplete ZIP directory");
    }
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const checksum = buf.readUInt32LE(offset + 16);
    const compressed = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
    if (next > centralEnd) throw new Error("bulk: truncated ZIP entry");
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLength);
    const local = buf.readUInt32LE(offset + 42);
    offset = next;
    if (selected && !selected.has(name) || typeof wanted === "function" && !wanted(name)) continue;
    if ((flags & 1) || (method !== 0 && method !== 8) || out.has(name) ||
        local + 30 > central || buf.readUInt32LE(local) !== SIG_LOCAL) {
      throw new Error("bulk: invalid or unsupported ZIP entry");
    }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compressed > central || size > remaining || (method === 0 && compressed !== size)) {
      throw new Error("bulk: invalid ZIP entry size or unzip limit exceeded");
    }
    const bytes = buf.subarray(start, start + compressed);
    let data: Buffer;
    try {
      data = method === 0 ? bytes : zlib.inflateRawSync(bytes, { maxOutputLength: Math.max(1, size) });
    } catch {
      throw new Error("bulk: invalid deflated data or unzip size limit exceeded");
    }
    if (data.length !== size || crc32(data) !== checksum) throw new Error("bulk: ZIP entry size or checksum mismatch");
    remaining -= data.length;
    out.set(name, data);
  }
  if (offset !== centralEnd) throw new Error("bulk: invalid ZIP directory size");
  return out;
}

const HOUR = 3_600_000;

function sourceDate(response: Response): string {
  const date = response.headers.get("last-modified");
  return date && Number.isFinite(Date.parse(date)) ? date : "";
}

export async function bulkDownload(url: string, init: RequestInit = {}, maxBytes = DOWNLOAD_LIMIT) {
  return withDeadline(120_000, async signal => {
    const response = await fetchPublic(url, init, signal);
    if (response.status !== 200 || response.headers.has("content-range") ||
        /(?:text\/html|application\/(?:xhtml\+xml|problem\+json))/i.test(response.headers.get("content-type") ?? "")) {
      discardBody(response);
      throw new Error(`bulk: invalid download (HTTP ${response.status})`);
    }
    const buffer = await readBody(response, maxBytes, signal);
    if (!buffer.length || /^\s*(?:<!doctype html|<html\b)/i.test(buffer.toString("utf8", 0, 256))) {
      throw new Error("bulk: empty download or HTML error page");
    }
    return { buffer, lastModified: sourceDate(response) };
  });
}

export async function bulkSourceDate(url: string, init: RequestInit = { method: "HEAD" }): Promise<string> {
  return withDeadline(8000, async signal => {
    const response = await fetchPublic(url, init, signal);
    discardBody(response);
    if (!response.ok) throw new Error(`bulk: freshness check failed (HTTP ${response.status})`);
    return sourceDate(response);
  });
}

export interface BulkStatus { builtAt: string; sourceLastModified: string; rowCount: number; stale: boolean }
interface BulkOptions {
  path: string;
  check: () => Promise<string>;
  build: (db: SqliteDb) => Promise<{ rowCount: number; lastModified: string }>;
  maxAgeMs?: number;
}

function regularFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error("bulk: unsafe cache file");
    return info.size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function databaseStatus(db: SqliteDb): Omit<BulkStatus, "stale"> {
  const values = new Map(db.prepare("SELECT key, value FROM meta").all().map(r => [r.key, r.value]));
  const rowCount = Number(values.get("row_count"));
  const builtAt = values.get("built_at");
  if (!Number.isSafeInteger(rowCount) || rowCount < 1 || !Number.isFinite(Date.parse(builtAt))) {
    throw new Error("bulk: invalid index metadata");
  }
  return { rowCount, builtAt, sourceLastModified: values.get("last_modified") ?? "" };
}

async function readStatus(path: string) {
  if (!regularFile(path)) return undefined;
  const db = await openSqlite(path, true);
  try { return databaseStatus(db); } catch { return undefined; } finally { db.close(); }
}

const pending = new Map<string, Promise<boolean>>();

async function refresh(options: BulkOptions): Promise<boolean> {
  const { path, check, build, maxAgeMs = 7 * 24 * HOUR } = options;
  const lockPath = `${path}.refresh.sqlite`;
  regularFile(lockPath);
  const lock = await openSqlite(lockPath);
  try {
    // SQLite's OS lock is released on process death. Poll asynchronously so
    // other queries in this process can continue while a builder owns it.
    const until = Date.now() + 15 * 60_000;
    for (;;) {
      try { lock.exec("BEGIN IMMEDIATE"); break; } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= until) throw error;
        await sleep(100);
      }
    }
    lock.exec("CREATE TABLE IF NOT EXISTS refresh (id INTEGER PRIMARY KEY, checked INTEGER, stale INTEGER)");
    const existing = await readStatus(path);
    const previous = lock.prepare("SELECT checked, stale FROM refresh WHERE id = 1").get();
    const now = Date.now();
    if (existing && previous && now - previous.checked >= 0 && now - previous.checked < HOUR) {
      lock.exec("COMMIT");
      return Boolean(previous.stale);
    }
    let stale = false;
    let failure: unknown;
    try {
      const remote = existing ? await check() : "";
      const needsBuild = !existing || (remote ? remote !== existing.sourceLastModified
        : now - Date.parse(existing.builtAt) >= maxAgeMs);
      if (needsBuild) {
        const temporary = mkdtempSync(join(dirname(path), ".bulk-"));
        try {
          const file = join(temporary, "index.sqlite");
          const db = await openSqlite(file);
          try {
            db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;");
            db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);");
            const { rowCount, lastModified } = await build(db);
            db.prepare("INSERT INTO meta(key,value) VALUES('row_count',?),('last_modified',?),('built_at',?)")
              .run(String(rowCount), lastModified || remote, new Date(Date.now()).toISOString());
            databaseStatus(db);
          } finally {
            db.close();
          }
          renameSync(file, path);
        } finally {
          rmSync(temporary, { recursive: true, force: true });
        }
      }
    } catch (error) {
      stale = true;
      failure = error;
    }
    lock.prepare("INSERT OR REPLACE INTO refresh VALUES (1, ?, ?)").run(now, Number(stale));
    lock.exec("COMMIT");
    if (stale && !existing) throw failure;
    return stale;
  } finally {
    lock.close();
  }
}

export async function ensureBulkDb(options: BulkOptions): Promise<{ db: SqliteDb; status: BulkStatus }> {
  let work = pending.get(options.path);
  if (!work) {
    work = refresh(options).finally(() => pending.delete(options.path));
    pending.set(options.path, work);
  }
  const stale = await work;
  const db = await openSqlite(options.path, true);
  try { return { db, status: { ...databaseStatus(db), stale } }; } catch (error) { db.close(); throw error; }
}

export function literalLike(text: string): string {
  return text.replace(/[!%_]/g, character => "!" + character);
}

export function normalizeEin(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits ? digits.padStart(9, "0") : "";
}

export function requireColumns(header: string[] | undefined, required: string[]): void {
  if (!header || required.some(column => !header.includes(column))) {
    throw new Error("bulk: unexpected dataset header");
  }
}

/** Keep a last successful parsed snapshot and coalesce reloads in this process. */
export function bulkSnapshot<T>(load: () => Promise<T>, ttlMs: number) {
  let snapshot: T | undefined;
  let checkedAt = -Infinity;
  let pending: Promise<T> | undefined;
  let generation = 0;
  return {
    get(): Promise<T> {
      if (pending) return pending;
      if (snapshot !== undefined && Date.now() - checkedAt < ttlMs) return Promise.resolve(snapshot);
      const version = generation;
      pending = load().then(value => {
        if (generation === version) {
          snapshot = value;
          checkedAt = Date.now();
        }
        return value;
      }).catch(error => {
        if (snapshot === undefined || generation !== version) throw error;
        checkedAt = Date.now() - ttlMs + Math.min(HOUR, ttlMs);
        return snapshot;
      }).finally(() => { if (generation === version) pending = undefined; });
      return pending;
    },
    clear() {
      generation++;
      snapshot = undefined;
      pending = undefined;
      checkedAt = -Infinity;
    },
  };
}

// ─── CSV parsing (RFC-4180 quoting; lazy, low-memory) ────────────────

/**
 * Yield CSV records one at a time from a string. Handles quoted fields with
 * embedded commas, quotes ("" escape), and newlines. Lazy, so a caller can
 * insert row-by-row without materializing every row.
 */
export function* csvRecords(s: string): Generator<string[]> {
  let i = 0;
  const n = s.length;
  while (i < n) {
    const fields: string[] = [];
    let field = "";
    let inQuotes = false;
    while (i < n) {
      const c = s[i];
      if (inQuotes) {
        if (c === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; }
          else { inQuotes = false; i++; }
        } else { field += c; i++; }
      } else if (c === '"') {
        inQuotes = true; i++;
      } else if (c === ",") {
        fields.push(field); field = ""; i++;
      } else if (c === "\n") {
        i++; break;
      } else if (c === "\r") {
        i += s[i + 1] === "\n" ? 2 : 1; break;
      } else { field += c; i++; }
    }
    if (inQuotes) throw new Error("bulk: incomplete quoted CSV field");
    fields.push(field); // the final field, ended by a newline or by EOF
    if (fields.length === 1 && fields[0] === "") continue; // skip blank line
    yield fields;
  }
}
