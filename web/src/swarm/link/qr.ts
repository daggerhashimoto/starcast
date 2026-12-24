/** QR codes for links, after ISO/IEC 18004. Always bytes, and about 15 % of a code can be repaired. */

/** For the versions 1 to 40: bytes for repairs per block, and the number of blocks. */
const REPAIRS = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35,
  37, 38, 40, 43, 45, 47, 49,
];
/** The empty border that scanners need, in modules. */
const BORDER = 4;

/** The small squares of a code, row by row. `null` is still free. */
export type Square = (boolean | null)[][];

/**
 * Draws a text as a QR code. Show it dark on a light ground:
 *
 *     <svg viewBox={`0 0 ${size} ${size}`}><path d={path} /></svg>
 */
export function qrCode(text: string): { path: string; size: number } {
  const square = squareOf(text);
  const rows = square.map((row, y) => {
    const runs = [...row.map((isDark) => (isDark ? "1" : "0")).join("").matchAll(/1+/g)];
    return runs.map(({ 0: { length }, index }) => `M${index + BORDER} ${y + BORDER}h${length}v1h-${length}z`).join("");
  });
  return { path: rows.join(""), size: square.length + 2 * BORDER };
}

/** The code without its border. The best of the eight masks is taken if none is asked for. */
export function squareOf(text: string, mask?: number): Square {
  const bytes = new TextEncoder().encode(text);
  for (let version = 1; version <= 40; version++) {
    const frame = frameOf(version);
    const free = frame.flat().filter((module) => module === null).length;
    const data = pad(bytes, version, (free >> 3) - REPAIRS[version - 1] * BLOCKS[version - 1]);
    if (!data) continue;
    const bits = withRepairs(data, version, free >> 3);
    const masks = mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [mask];
    const squares = masks.map((mask) => fill(frame, bits, mask)).map((square) => ({ square, cost: costOf(square) }));
    return squares.reduce((best, next) => (next.cost < best.cost ? next : best)).square;
  }
  throw new RangeError("This text is too long for a QR code.");
}

/** The parts that do not depend on the text. The place for the number of the mask stays light for now. */
function frameOf(version: number): Square {
  const size = 17 + 4 * version;
  const square: Square = Array.from({ length: size }, () => new Array<boolean | null>(size).fill(null));
  const draw = (x: number, y: number, isDark: boolean) => {
    if (x >= 0 && y >= 0 && x < size && y < size) square[y][x] = isDark;
  };
  /** Rings around a centre. `light` says which of them are light. */
  const rings = (x: number, y: number, radius: number, light: number[]) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        draw(x + dx, y + dy, !light.includes(Math.max(Math.abs(dx), Math.abs(dy))));
      }
    }
  };
  for (let i = 0; i < size; i++) {
    draw(i, 6, i % 2 === 0);
    draw(6, i, i % 2 === 0);
  }
  const count = version === 1 ? 0 : Math.floor(version / 7) + 2;
  const step = 2 * Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4));
  const centres = Array.from({ length: count }, (_, i) => (i === 0 ? 6 : size - 7 - step * (count - 1 - i)));
  for (const [i, y] of centres.entries()) {
    for (const [j, x] of centres.entries()) {
      const isCorner = [i, j].every((at) => at === 0 || at === count - 1) && i + j < 2 * count - 2;
      if (!isCorner) rings(x, y, 2, [1]);
    }
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) rings(x, y, 4, [2, 4]);
  drawMask(square, null);
  if (version >= 7) {
    const bits = (version << 12) | remainder(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      square[a][b] = square[b][a] = ((bits >> i) & 1) === 1;
    }
  }
  return square;
}

/** Writes down twice which mask was used. */
function drawMask(square: Square, mask: number | null): void {
  const size = square.length;
  const bits = mask === null ? 0 : ((mask << 10) | remainder(mask, 10, 0x537)) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const isDark = ((bits >> i) & 1) === 1;
    const [x, y] = i < 6 ? [8, i] : i < 8 ? [8, i + 1] : i === 8 ? [7, 8] : [14 - i, 8];
    square[y][x] = isDark;
    if (i < 8) square[8][size - 1 - i] = isDark;
    else square[size - 15 + i][8] = isDark;
  }
  square[size - 8][8] = true;
}

/** What is left when a number is divided the way the standard asks for, without carrying. */
function remainder(value: number, length: number, divisor: number): number {
  let rest = value;
  for (let i = 0; i < length; i++) rest = (rest << 1) ^ ((rest >> (length - 1)) * divisor);
  return rest;
}

/** The text with its length in front, and filled up. Null if it does not fit. */
function pad(bytes: Uint8Array, version: number, room: number): Uint8Array | null {
  const length = version < 10 ? [bytes.length] : [bytes.length >> 8, bytes.length & 255];
  if (bytes.length + length.length + 1 > room || (version < 10 && bytes.length > 255)) return null;
  const all = [4, ...[...length, ...bytes].flatMap((byte) => [byte >> 4, byte & 15]), 0];
  const data = new Uint8Array(room).map((_, i) => ((i - all.length / 2) % 2 === 0 ? 0xec : 0x11));
  for (let i = 0; i < all.length; i += 2) data[i / 2] = 16 * all[i] + all[i + 1];
  return data;
}

/** Splits the data into blocks, works out the bytes for repairs, and mixes all of it. */
function withRepairs(data: Uint8Array, version: number, total: number): Uint8Array {
  const [repairs, count] = [REPAIRS[version - 1], BLOCKS[version - 1]];
  const short = Math.floor(total / count) - repairs;
  const shorts = count - (total % count);
  const blocks = Array.from({ length: count }, (_, i) => {
    const start = i * short + Math.max(0, i - shorts);
    return data.subarray(start, start + short + (i < shorts ? 0 : 1));
  });
  const ends = blocks.map((block) => repairsFor(block, repairs));
  const mix = (parts: Uint8Array[], length: number) =>
    Array.from({ length }, (_, i) => parts.filter((part) => i < part.length).map((part) => part[i])).flat();
  return Uint8Array.from([...mix(blocks, short + 1), ...mix(ends, repairs)]);
}

/** Reed-Solomon. */
function repairsFor(block: Uint8Array, count: number): Uint8Array {
  const divisor = new Uint8Array(count);
  divisor[count - 1] = 1;
  for (let i = 0, root = 1; i < count; i++, root = times(root, 2)) {
    for (let j = 0; j < count; j++) divisor[j] = times(divisor[j], root) ^ (divisor[j + 1] ?? 0);
  }
  const rest = new Uint8Array(count);
  for (const byte of block) {
    const factor = byte ^ rest[0];
    rest.copyWithin(0, 1);
    rest[count - 1] = 0;
    for (let j = 0; j < count; j++) rest[j] ^= times(divisor[j], factor);
  }
  return rest;
}

/** Multiplies in the field with 256 elements that QR codes use. */
function times(a: number, b: number): number {
  let product = 0;
  for (let i = 7; i >= 0; i--) product = (product << 1) ^ ((product >> 7) * 0x11d) ^ (((b >> i) & 1) * a);
  return product;
}

/** Writes the bits in columns of two, up and down, from the right to the left. */
function fill(frame: Square, bytes: Uint8Array, mask: number): Square {
  const square = frame.map((row) => [...row]);
  const size = square.length;
  let at = 0;
  for (let right = size - 1; right > 0; right -= right === 8 ? 3 : 2) {
    const isUp = ((right + 1) & 2) === 0;
    for (let i = 0; i < 2 * size; i++) {
      const [x, y] = [right - (i & 1), isUp ? size - 1 - (i >> 1) : i >> 1];
      if (square[y][x] !== null) continue;
      const bit = (bytes[at >> 3] ?? 0) & (128 >> (at & 7));
      square[y][x] = bit > 0 !== isMasked(mask, x, y);
      at++;
    }
  }
  drawMask(square, mask);
  return square;
}

function isMasked(mask: number, x: number, y: number): boolean {
  const product = x * y;
  const pattern = [
    (x + y) % 2,
    y % 2,
    x % 3,
    (x + y) % 3,
    (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
    (product % 2) + (product % 3),
    ((product % 2) + (product % 3)) % 2,
    (((x + y) % 2) + (product % 3)) % 2,
  ];
  return pattern[mask] === 0;
}

/** How hard a code is to read: long lines, blocks, patterns like the corners, and too much of one colour. */
function costOf(square: Square): number {
  const lines = (at: (a: number, b: number) => boolean | null) =>
    square.map((_, a) => square.map((_, b) => (at(a, b) ? "1" : "0")).join(""));
  const rows = lines((y, x) => square[y][x]);
  const columns = lines((x, y) => square[y][x]);
  let cost = 0;
  for (const line of [...rows, ...columns]) {
    for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) cost += run.length - 2;
    cost += 40 * (line.match(/(?=10111010000|00001011101)/g)?.length ?? 0);
  }
  for (let y = 1; y < rows.length; y++) {
    for (let x = 1; x < rows.length; x++) {
      const [a, b] = [rows[y - 1].slice(x - 1, x + 1), rows[y].slice(x - 1, x + 1)];
      if (a === b && a[0] === a[1]) cost += 3;
    }
  }
  const dark = rows.join("").replaceAll("0", "").length / rows.length ** 2;
  return cost + 10 * Math.floor(Math.abs(dark - 0.5) * 20);
}
