/**
 * Deflate64 decoder for ZIP method 9. Original implementation under this
 * project's MIT license, based on RFC 1951 and PKWARE APPNOTE section 5.6.2.
 */
class Bits {
  position = 0;
  constructor(private readonly input: Buffer) {}

  read(count: number): number {
    if (this.position + count > this.input.length * 8) throw new Error("Truncated Deflate64 stream");
    let value = 0;
    for (let bit = 0; bit < count; bit++, this.position++) {
      value |= ((this.input[this.position >>> 3] >>> (this.position & 7)) & 1) << bit;
    }
    return value;
  }

  align(): void {
    this.position = Math.ceil(this.position / 8) * 8;
  }
}

function huffman(lengths: number[]) {
  const max = Math.max(...lengths);
  const counts = new Array<number>(max + 1).fill(0);
  for (const length of lengths) if (length) counts[length]++;
  const next = new Array<number>(max + 1).fill(0);
  for (let length = 1; length <= max; length++) {
    next[length] = (next[length - 1] + counts[length - 1]) * 2;
    if (next[length] + counts[length] > 2 ** length) throw new Error("Oversubscribed Deflate64 Huffman tree");
  }
  const symbols = new Map<number, number>();
  lengths.forEach((length, symbol) => {
    if (length) symbols.set(2 ** length + next[length]++, symbol);
  });
  return (bits: Bits) => {
    let prefix = 1;
    for (let length = 1; length <= max; length++) {
      prefix = prefix * 2 + bits.read(1);
      const symbol = symbols.get(prefix);
      if (symbol !== undefined) return symbol;
    }
    throw new Error("Invalid Deflate64 Huffman code");
  };
}

const fixedLiterals = huffman(Array.from({ length: 288 }, (_, code) =>
  code < 144 ? 8 : code < 256 ? 9 : code < 280 ? 7 : 8,
));
const fixedDistances = huffman(new Array<number>(32).fill(5));
const lengthBases = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 3];
const lengthExtras = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 4, 5, 5, 5, 5, 16];
const codeOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function dynamicTrees(bits: Bits) {
  const literals = bits.read(5) + 257;
  const distances = bits.read(5) + 1;
  const count = bits.read(4) + 4;
  if (literals > 286) throw new Error("Invalid Deflate64 literal count");
  const codes = new Array<number>(19).fill(0);
  for (let index = 0; index < count; index++) codes[codeOrder[index]] = bits.read(3);
  const code = huffman(codes);
  const lengths: number[] = [];
  while (lengths.length < literals + distances) {
    const symbol = code(bits);
    if (symbol < 16) {
      lengths.push(symbol);
      continue;
    }
    if (symbol === 16 && !lengths.length) throw new Error("Invalid Deflate64 repeat code");
    const repeat = symbol === 16 ? bits.read(2) + 3 : symbol === 17 ? bits.read(3) + 3 : bits.read(7) + 11;
    if (lengths.length + repeat > literals + distances) throw new Error("Excess Deflate64 code lengths");
    const previous = symbol === 16 ? lengths.at(-1)! : 0;
    for (let copy = 0; copy < repeat; copy++) lengths.push(previous);
  }
  if (!lengths[256]) throw new Error("Deflate64 end-of-block code is missing");
  return { literal: huffman(lengths.slice(0, literals)), distance: huffman(lengths.slice(literals)) };
}

/** Decode one raw method 9 member into its prevalidated ZIP output size. */
export function inflateDeflate64(input: Buffer, size: number): Buffer {
  const bits = new Bits(input);
  const output = Buffer.allocUnsafe(size);
  let offset = 0;
  let final = false;
  while (!final) {
    final = bits.read(1) === 1;
    const type = bits.read(2);
    if (type === 0) {
      bits.align();
      const length = bits.read(16);
      if ((length ^ 0xffff) !== bits.read(16)) throw new Error("Invalid Deflate64 stored block length");
      const start = bits.position / 8;
      if (offset + length > size || start + length > input.length) throw new Error("Invalid Deflate64 stored block length");
      input.copy(output, offset, start, start + length);
      bits.position += length * 8;
      offset += length;
      continue;
    }
    if (type === 3) throw new Error("Invalid Deflate64 block type");
    const { literal, distance } = type === 1
      ? { literal: fixedLiterals, distance: fixedDistances }
      : dynamicTrees(bits);
    for (;;) {
      const symbol = literal(bits);
      if (symbol === 256) break;
      if (symbol < 256) {
        if (offset === size) throw new Error("Deflate64 output exceeds declared length");
        output[offset++] = symbol;
        continue;
      }
      const index = symbol - 257;
      if (index >= lengthBases.length) throw new Error("Invalid Deflate64 length code");
      const length = lengthBases[index] + bits.read(lengthExtras[index]);
      const distanceCode = distance(bits);
      const extra = Math.max(0, (distanceCode >>> 1) - 1);
      const base = distanceCode < 4 ? distanceCode + 1 : ((2 + (distanceCode & 1)) << extra) + 1;
      const back = base + bits.read(extra);
      if (back > offset || offset + length > size) throw new Error("Invalid Deflate64 match distance or length");
      for (let copy = 0; copy < length; copy++, offset++) output[offset] = output[offset - back];
    }
  }
  if (offset !== size || Math.ceil(bits.position / 8) !== input.length) throw new Error("Deflate64 length mismatch");
  return output;
}
