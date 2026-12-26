import { inflateRawSync } from "node:zlib";
import { inflateDeflate64 } from "./deflate64.js";

const maxDirectory = 64 * 1024 * 1024;
const maxMember = 32 * 1024 * 1024;
const endSignature = 0x06054b50;
const centralSignature = 0x02014b50;
const localSignature = 0x04034b50;

type Range = { start: number; end: number } | { suffix: number };
type ArchiveVersion = { size: number; etag?: string; modified?: string };

async function part(url: string, range: Range, version?: ArchiveVersion) {
  const header = "suffix" in range ? `bytes=-${range.suffix}` : `bytes=${range.start}-${range.end}`;
  const headers: Record<string, string> = { Range: header, "Accept-Encoding": "identity" };
  const validator = version?.etag && !version.etag.startsWith("W/") ? version.etag : version?.modified;
  if (validator) headers["If-Range"] = validator;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range") ?? "");
  const [, first, last, total] = contentRange ?? [];
  const [start, end, size] = [Number(first), Number(last), Number(total)];
  const etag = response.headers.get("etag") ?? undefined;
  const modified = response.headers.get("last-modified") ?? undefined;
  const encoding = response.headers.get("content-encoding");
  const exact = "suffix" in range
    ? start === size - range.suffix && end === size - 1
    : start === range.start && end === range.end;
  const length = end - start + 1;
  if (response.status !== 206 || !response.body || !exact || ![start, end, size].every(Number.isSafeInteger)
    || start < 0 || start > end || end >= size || length >= size || (encoding && encoding !== "identity")
    || (version && (size !== version.size || (version.etag && etag !== version.etag)
      || (version.modified && modified !== version.modified)))) {
    await response.body?.cancel();
    if (!version && response.status === 404) return undefined;
    throw new Error(`IRS ZIP requires an exact HTTP 206 byte range for ${header}; received HTTP ${response.status}`);
  }

  const buffer = Buffer.allocUnsafe(length);
  const reader = response.body.getReader();
  let count = 0;
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      done = chunk.done;
      if (chunk.done) break;
      const { value } = chunk;
      if (count + value.length > length) throw new Error("IRS ZIP range body exceeds declared length");
      buffer.set(value, count);
      count += value.length;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (count !== length) throw new Error("IRS ZIP range body length mismatch");
  return { version: { size, etag, modified }, bytes: buffer };
}

interface Entry {
  filename: Buffer;
  offset: number;
  flags: number;
  method: number;
  crc: number;
  compressed: number;
  expanded: number;
}

interface Archive {
  url: string;
  version: ArchiveVersion;
  entries: Map<string, Entry>;
  directoryOffset: number;
}

function findEnd(tail: Buffer) {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === endSignature && i + 22 + tail.readUInt16LE(i + 20) === tail.length) return i;
  }
  return -1;
}

function uint64(buffer: Buffer, position: number) {
  const number = Number(buffer.readBigUInt64LE(position));
  if (!Number.isSafeInteger(number)) throw new Error("IRS ZIP64 value is too large");
  return number;
}

async function directoryLocation(url: string, version: ArchiveVersion, tail: Buffer, end: number) {
  let directoryEnd = version.size - tail.length + end;
  let count = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let directoryOffset = tail.readUInt32LE(end + 16);
  if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || tail.readUInt16LE(end + 8) !== count) {
    throw new Error("IRS ZIP uses an unsupported multi-disk directory");
  }
  if (count === 0xffff || size === 0xffffffff || directoryOffset === 0xffffffff) {
    if (directoryEnd < 20) throw new Error("IRS ZIP64 locator is missing");
    const locatorStart = directoryEnd - 20;
    const locator = end >= 20 ? tail.subarray(end - 20, end)
      : (await part(url, { start: locatorStart, end: directoryEnd - 1 }, version))!.bytes;
    const disks = locator.readUInt32LE(16);
    if (locator.readUInt32LE(0) !== 0x07064b50 || locator.readUInt32LE(4) || disks > 1) {
      throw new Error("IRS ZIP64 locator is invalid or spans multiple disks");
    }
    directoryEnd = uint64(locator, 8);
    if (locatorStart - directoryEnd < 56) throw new Error("IRS ZIP64 directory record has an invalid offset");
    const record = (await part(url, { start: directoryEnd, end: directoryEnd + 55 }, version))!.bytes;
    if (record.readUInt32LE(0) !== 0x06064b50 || uint64(record, 4) !== locatorStart - directoryEnd - 12
      || record.readUInt32LE(16) || record.readUInt32LE(20) || uint64(record, 24) !== uint64(record, 32)) {
      throw new Error("IRS ZIP64 directory record is invalid or spans multiple disks");
    }
    const zip64Count = uint64(record, 32);
    const zip64Size = uint64(record, 40);
    const zip64Offset = uint64(record, 48);
    // IRS archives can write zero here despite having one disk. Require both end
    // records to agree on the directory, with ZIP64 needed for the entry count.
    if (disks === 0 && (count !== 0xffff || zip64Count < count || size === 0xffffffff ||
        directoryOffset === 0xffffffff || size !== zip64Size || directoryOffset !== zip64Offset)) {
      throw new Error("IRS ZIP64 zero disk count lacks a matching single-disk directory");
    }
    count = zip64Count;
    size = zip64Size;
    directoryOffset = zip64Offset;
  }
  return { count, size, directoryOffset, directoryEnd };
}

function entrySizes(directory: Buffer, offset: number, filenameEnd: number) {
  const sizes = [directory.readUInt32LE(offset + 24), directory.readUInt32LE(offset + 20), directory.readUInt32LE(offset + 42)];
  if (directory.readUInt16LE(offset + 34)) throw new Error("IRS ZIP member spans multiple disks");
  if (sizes.includes(0xffffffff)) {
    const end = filenameEnd + directory.readUInt16LE(offset + 30);
    for (let start = filenameEnd; start + 4 <= end;) {
      const id = directory.readUInt16LE(start);
      const next = start + 4 + directory.readUInt16LE(start + 2);
      if (next > end) break;
      if (id === 1) {
        let position = start + 4;
        return sizes.map(value => {
          if (value !== 0xffffffff) return value;
          if (position + 8 > next) throw new Error("IRS ZIP64 entry sizes are truncated");
          const size = uint64(directory, position);
          position += 8;
          return size;
        });
      }
      start = next;
    }
    throw new Error("IRS ZIP64 member lacks size or offset fields");
  }
  return sizes;
}

/** Read the ZIP tail and central directory. No member body is read here. */
export async function openZip(url: string): Promise<Archive | undefined> {
  const initial = await part(url, { suffix: 22 });
  if (!initial) return undefined;
  const { version } = initial;
  let tail = initial.bytes;
  let end = findEnd(tail);
  if (end < 0 && version.size > 23) {
    tail = (await part(url, { suffix: Math.min(65_557, version.size - 1) }, version))!.bytes;
    end = findEnd(tail);
  }
  if (end < 0) throw new Error("IRS ZIP has no valid end-of-central-directory record");
  const { count, size, directoryOffset, directoryEnd } = await directoryLocation(url, version, tail, end);
  const entries = new Map<string, Entry>();
  if (!count && !size) return { url, version, entries, directoryOffset };
  if (!count || size > maxDirectory || size < count * 46
    || size !== directoryEnd - directoryOffset || directoryOffset === 0) {
    throw new Error("IRS ZIP central directory size or offset is invalid");
  }
  const directory = (await part(url, { start: directoryOffset, end: directoryOffset + size - 1 }, version))!.bytes;
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > size || directory.readUInt32LE(offset) !== centralSignature) {
      throw new Error("IRS ZIP has a malformed central directory entry");
    }
    const filenameEnd = offset + 46 + directory.readUInt16LE(offset + 28);
    const next = filenameEnd + directory.readUInt16LE(offset + 30) + directory.readUInt16LE(offset + 32);
    if (next > size) throw new Error("IRS ZIP has a truncated central directory entry");
    const filename = directory.subarray(offset + 46, filenameEnd);
    const id = /(?:^|\/)(\d{1,25})(?:_public)?\.xml$/i.exec(filename.toString("utf8"))?.[1];
    if (id) {
      if (entries.has(id)) throw new Error("IRS ZIP contains duplicate filing members");
      const [expanded, compressed, localOffset] = entrySizes(directory, offset, filenameEnd);
      entries.set(id, {
        filename, offset: localOffset, flags: directory.readUInt16LE(offset + 8),
        method: directory.readUInt16LE(offset + 10), crc: directory.readUInt32LE(offset + 16),
        compressed, expanded,
      });
    }
    offset = next;
  }
  if (offset !== size) throw new Error("IRS ZIP central directory length mismatch");
  return { url, version, entries, directoryOffset };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

function crc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

export async function readMember(archive: Archive, objectId: string): Promise<Buffer | undefined> {
  const entry = archive.entries.get(objectId);
  if (!entry) return undefined;
  const { url, version, directoryOffset } = archive;
  const { offset, compressed, expanded, flags, method } = entry;
  if (flags & 0x2041 || ![0, 8, 9].includes(method)) throw new Error(`Unsupported IRS ZIP member flags or method ${method}`);
  if (offset + 30 >= directoryOffset || compressed > maxMember || expanded > maxMember || !compressed || !expanded) {
    throw new Error("IRS ZIP member exceeds allowed size or has an invalid offset");
  }
  const local = (await part(url, { start: offset, end: offset + 29 }, version))!.bytes;
  if (local.readUInt32LE(0) !== localSignature || local.readUInt16LE(6) !== flags
    || local.readUInt16LE(8) !== method || local.readUInt16LE(26) !== entry.filename.length) {
    throw new Error("IRS ZIP local header disagrees with the central directory");
  }
  if (!(flags & 8) && (local.readUInt32LE(14) !== entry.crc
    || local.readUInt32LE(18) !== compressed || local.readUInt32LE(22) !== expanded)) {
    throw new Error("IRS ZIP local member size or CRC disagrees with the central directory");
  }
  const start = offset + 30 + entry.filename.length + local.readUInt16LE(28);
  if (start + compressed > directoryOffset) throw new Error("IRS ZIP member extends into the central directory");
  const data = (await part(url, { start: offset + 30, end: start + compressed - 1 }, version))!.bytes;
  if (!data.subarray(0, entry.filename.length).equals(entry.filename)) throw new Error("IRS ZIP local filename mismatch");
  const raw = data.subarray(start - (offset + 30));
  let xml: Buffer;
  if (method === 0) xml = raw;
  else if (method === 9) xml = inflateDeflate64(raw, expanded);
  else {
    try {
      xml = inflateRawSync(raw, { maxOutputLength: expanded });
    } catch (cause) {
      throw new Error("IRS ZIP deflate stream or expanded length is invalid", { cause });
    }
  }
  if (xml.length !== expanded) throw new Error("IRS ZIP expanded length mismatch");
  if (crc32(xml) !== entry.crc) throw new Error("IRS ZIP filing CRC mismatch");
  return xml;
}
