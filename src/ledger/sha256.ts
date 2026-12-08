/**
 * Incremental SHA-256 with a serializable state.
 *
 * Node's `crypto` hash objects cannot be persisted, and a resumed upload must
 * not re-read the confirmed bytes just to rebuild the digest.  Keeping the
 * compression state (eight words, one partial block, and the processed
 * length) lets a new process continue exactly where the previous one stopped.
 */

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

export interface Sha256State {
  hash: number[];
  buffer: string;
  bufferLength: number;
  length: number;
}

function rotate(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function compress(hash: Uint32Array, block: Uint8Array, at: number, words: Uint32Array): void {
  for (let index = 0; index < 16; index++) {
    const position = at + index * 4;
    words[index] = ((block[position]! << 24) | (block[position + 1]! << 16) |
      (block[position + 2]! << 8) | block[position + 3]!) >>> 0;
  }
  for (let index = 16; index < 64; index++) {
    const before15 = words[index - 15]!;
    const before2 = words[index - 2]!;
    const small = rotate(before15, 7) ^ rotate(before15, 18) ^ (before15 >>> 3);
    const large = rotate(before2, 17) ^ rotate(before2, 19) ^ (before2 >>> 10);
    words[index] = (words[index - 16]! + small + words[index - 7]! + large) >>> 0;
  }
  let a = hash[0]!;
  let b = hash[1]!;
  let c = hash[2]!;
  let d = hash[3]!;
  let e = hash[4]!;
  let f = hash[5]!;
  let g = hash[6]!;
  let h = hash[7]!;
  for (let index = 0; index < 64; index++) {
    const sum1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
    const choice = (e & f) ^ (~e & g);
    const first = (h + sum1 + choice + K[index]! + words[index]!) >>> 0;
    const sum0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const second = (sum0 + majority) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + first) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (first + second) >>> 0;
  }
  hash[0] = (hash[0]! + a) >>> 0;
  hash[1] = (hash[1]! + b) >>> 0;
  hash[2] = (hash[2]! + c) >>> 0;
  hash[3] = (hash[3]! + d) >>> 0;
  hash[4] = (hash[4]! + e) >>> 0;
  hash[5] = (hash[5]! + f) >>> 0;
  hash[6] = (hash[6]! + g) >>> 0;
  hash[7] = (hash[7]! + h) >>> 0;
}

export class Sha256 {
  private hash: Uint32Array = Uint32Array.from(INITIAL);
  private buffer = Buffer.alloc(64);
  private bufferLength = 0;
  private length = 0;
  private readonly words = new Uint32Array(64);

  update(data: Uint8Array): this {
    let at = 0;
    if (this.bufferLength) {
      const fill = Math.min(64 - this.bufferLength, data.length);
      this.buffer.set(data.subarray(0, fill), this.bufferLength);
      this.bufferLength += fill;
      this.length += fill;
      at = fill;
      if (this.bufferLength === 64) {
        compress(this.hash, this.buffer, 0, this.words);
        this.bufferLength = 0;
      }
    }
    while (at + 64 <= data.length) {
      compress(this.hash, data, at, this.words);
      this.length += 64;
      at += 64;
    }
    if (at < data.length) {
      const rest = data.length - at;
      this.buffer.set(data.subarray(at), 0);
      this.bufferLength = rest;
      this.length += rest;
    }
    return this;
  }

  digest(): string {
    const hash = Uint32Array.from(this.hash);
    const padding = this.padded(Buffer.from(this.buffer.subarray(0, this.bufferLength)), this.length);
    for (let at = 0; at < padding.length; at += 64) {
      compress(hash, padding, at, new Uint32Array(64));
    }
    return Array.from(hash, word => word.toString(16).padStart(8, "0")).join("");
  }

  snapshot(): Sha256State {
    return {
      hash: Array.from(this.hash),
      buffer: this.buffer.subarray(0, this.bufferLength).toString("base64"),
      bufferLength: this.bufferLength,
      length: this.length,
    };
  }

  static restore(state: Sha256State): Sha256 {
    if (!Array.isArray(state.hash) || state.hash.length !== 8 ||
        !state.hash.every(word => Number.isInteger(word) && word >= 0 && word <= 0xffffffff) ||
        typeof state.buffer !== "string" ||
        !Number.isSafeInteger(state.bufferLength) || state.bufferLength < 0 || state.bufferLength > 64 ||
        !Number.isSafeInteger(state.length) || state.length < 0) {
      throw new RangeError("摘要进度无效");
    }
    const buffer = Buffer.from(state.buffer, "base64");
    if (buffer.length !== state.bufferLength) throw new RangeError("摘要进度与保留字节不符");
    const hasher = new Sha256();
    hasher.hash = Uint32Array.from(state.hash);
    buffer.copy(hasher.buffer, 0);
    hasher.bufferLength = state.bufferLength;
    hasher.length = state.length;
    return hasher;
  }

  private padded(buffer: Buffer, length: number): Buffer {
    const size = Math.ceil((buffer.length + 1 + 8) / 64) * 64;
    const block = Buffer.alloc(size);
    buffer.copy(block, 0);
    block[buffer.length] = 0x80;
    block.writeBigUInt64BE(BigInt(length) * 8n, size - 8);
    return block;
  }
}
