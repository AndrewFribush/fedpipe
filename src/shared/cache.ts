import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { byteLimit } from "./http.js";

const MAX_ENTRIES = 200;
const MAX_ENTRY_BYTES = 2_000_000;
const MAX_MEMORY_ENTRIES = 8;
const MAX_MEMORY_BYTES = 16 * 1024 * 1024;

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function directory(path: string): string {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || (typeof process.getuid === "function" && info.uid !== process.getuid()) ||
      (info.mode & 0o022) !== 0) throw new Error("unsafe cache directory");
  return path;
}

export function cacheDirectory(subdir?: string): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = directory(join(base, "fedpipe"));
  if (!subdir) return root;
  if (!/^[a-z0-9_-]+$/i.test(subdir)) throw new Error("invalid cache directory name");
  return directory(join(root, subdir));
}

function readSmallFile(path: string, maximum: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maximum || info.nlink !== 1) throw new Error("invalid cache file");
    const buffer = Buffer.alloc(info.size);
    const length = readSync(fd, buffer, 0, buffer.length, null);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, content: string): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* renamed or never created */ }
  }
}

interface Entry { data: unknown; expires: number }
interface MemoryEntry extends Entry { bytes: number }
interface CacheVersion { scope?: string; generation: string }

export class DiskCache {
  private readonly entries = new Map<string, MemoryEntry>();
  private active?: CacheVersion;

  constructor(private readonly ttlMs: number, private readonly namespace: string) {}

  version(): CacheVersion {
    if (this.ttlMs > 0) {
      try {
        const root = cacheDirectory();
        // The previous format embedded raw request URLs and POST bodies.
        try { unlinkSync(join(root, "cache.json")); } catch { /* already absent */ }
        const scopes = directory(join(root, "responses-v2"));
        const scope = directory(join(scopes, digest(this.namespace)));
        const generation = this.generation(scope);
        return { scope, generation };
      } catch { /* disk cache is optional */ }
    }
    return { generation: "memory" };
  }

  private generation(scope: string): string {
    try {
      const value = readSmallFile(join(scope, "generation"), 36);
      if (!/^[0-9a-f-]{36}$/.test(value)) throw new Error("invalid cache generation");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "initial";
      throw error;
    }
  }

  private activate(version: CacheVersion): void {
    if (this.active?.scope === version.scope && this.active?.generation === version.generation) return;
    this.active = version;
    this.entries.clear();
  }

  get(key: string, version: CacheVersion): unknown {
    if (this.ttlMs <= 0) return undefined;
    this.activate(version);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry && entry.expires > Date.now()) {
      this.entries.set(key, entry);
      return entry.data;
    }
    if (!version.scope) return undefined;
    try {
      const folder = directory(join(version.scope, version.generation));
      const stored = JSON.parse(readSmallFile(join(folder, key), MAX_ENTRY_BYTES + 256)) as Entry;
      if (stored.expires > Date.now()) return stored.data;
    } catch { /* miss or unusable file */ }
    return undefined;
  }

  set(key: string, version: CacheVersion, data: unknown, persist: boolean): void {
    if (this.ttlMs <= 0) return;
    const current = this.version();
    if (current.scope !== version.scope || current.generation !== version.generation) return;
    this.activate(version);
    const entry = { data, expires: Date.now() + this.ttlMs };
    try {
      const serialized = JSON.stringify(entry);
      const bytes = Buffer.byteLength(serialized);
      if (!persist || !version.scope || bytes > byteLimit(process.env.FEDPIPE_CACHE_MAX_ENTRY_BYTES, MAX_ENTRY_BYTES)) {
        if (bytes > MAX_MEMORY_BYTES) return;
        this.entries.delete(key);
        this.entries.set(key, { ...entry, bytes });
        let total = [...this.entries.values()].reduce((sum, item) => sum + item.bytes, 0);
        for (const [oldKey, oldEntry] of this.entries) {
          if (this.entries.size <= MAX_MEMORY_ENTRIES && total <= MAX_MEMORY_BYTES) break;
          total -= oldEntry.bytes;
          this.entries.delete(oldKey);
        }
        return;
      }
      const folder = directory(join(version.scope, version.generation));
      atomicWrite(join(folder, key), serialized);
      const files = readdirSync(folder).filter(file => /^[a-f0-9]{64}$/.test(file));
      if (files.length <= MAX_ENTRIES) return;
      const updated = files.map(file => {
        const path = join(folder, file);
        try { return { path, time: statSync(path).mtimeMs }; } catch { return { path, time: 0 }; }
      }).sort((a, b) => a.time - b.time);
      for (const { path } of updated.slice(0, files.length - MAX_ENTRIES)) {
        try { unlinkSync(path); } catch { /* concurrent eviction */ }
      }
    } catch { /* disk cache is optional */ }
  }

  clear(): void {
    this.entries.clear();
    const version = this.version();
    if (!version.scope) return;
    try {
      atomicWrite(join(version.scope, "generation"), randomUUID());
      const old = join(version.scope, version.generation);
      if (lstatSync(old).isDirectory()) {
        for (const file of readdirSync(old)) {
          if (/^[a-f0-9]{64}$/.test(file)) {
            try { unlinkSync(join(old, file)); } catch { /* concurrent eviction */ }
          }
        }
        try { rmdirSync(old); } catch { /* another operation is finishing */ }
      }
    } catch { /* disk cache is optional */ }
  }
}
