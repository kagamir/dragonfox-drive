/**
 * PNG wire format shared with Android and the local storage codec. Using
 * stored DEFLATE blocks makes the complete image length predictable, even
 * when every pixel has a different payload. Only IHDR, IDAT and IEND exist.
 */
const MAX_BLOCK = 65535;
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const IHDR = 0x49484452, IDAT = 0x49444154, IEND = 0x49454e44;

function pngSize(width: number, height: number) {
  const filtered = (width * 3 + 1) * height;
  return 63 + filtered + 5 * Math.ceil(filtered / MAX_BLOCK);
}

export function pngGeometry(target: number, dense = false) {
  let width = Math.floor(Math.sqrt((target - 63) / 3) / 4) * 4;
  while (pngSize(width, width) > target) width -= 4;
  let height = Math.floor((target - 63) / (3 * width + 1));
  while (pngSize(width, height) > target) height--;
  const frameSize = width * height * 3;
  return { width, height, frameSize, frames: 1, capacity: dense ? frameSize : frameSize / 2, size: pngSize(width, height) };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n >>> 0;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

type Geometry = ReturnType<typeof pngGeometry>;

/** Walk the single canonical stream in both directions. On reads the layout
 * comes from the encrypted catalog, never from a provider-supplied length. */
function transfer(g: Geometry, bytes: Uint8Array, pixels: Uint8Array, writing: boolean) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stride = g.width * 3;
  const filtered = new Uint8Array((stride + 1) * g.height);
  function check(condition: boolean) {
    if (!condition) throw new Error("Invalid PNG storage object.");
  }
  function word(at: number, value: number) {
    if (writing) view.setUint32(at, value);
    else check(view.getUint32(at) === value);
  }
  function literal(at: number, value: Uint8Array) {
    if (writing) bytes.set(value, at);
    else check(value.every((v, i) => bytes[at + i] === v));
  }

  check(bytes.length === g.size && pixels.length === g.frameSize);
  literal(0, SIGNATURE);
  word(8, 13);
  word(12, IHDR);
  word(16, g.width);
  word(20, g.height);
  literal(24, Uint8Array.of(8, 2, 0, 0, 0)); // RGB8, no interlacing
  word(29, crc32(bytes.subarray(12, 29)));
  word(33, g.size - 57);
  word(37, IDAT);
  literal(41, Uint8Array.of(0x78, 0x01));
  if (writing) {
    for (let y = 0; y < g.height; y++) {
      filtered.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
  }

  let at = 43;
  for (let i = 0; i < filtered.length; i += MAX_BLOCK) {
    const block = filtered.subarray(i, i + MAX_BLOCK);
    const len = block.length;
    const last = i + len === filtered.length;
    literal(at, Uint8Array.of(last ? 1 : 0, len, len >> 8, ~len, ~len >> 8));
    at += 5;
    if (writing) bytes.set(block, at);
    else block.set(bytes.subarray(at, at + len));
    at += len;
  }
  word(at, adler32(filtered));
  word(at + 4, crc32(bytes.subarray(37, at + 4)));
  word(at + 8, 0);
  word(at + 12, IEND);
  word(at + 16, 0xae426082);
  check(at + 20 === bytes.length);

  if (!writing) {
    for (let y = 0; y < g.height; y++) {
      const pos = y * (stride + 1);
      check(filtered[pos] === 0);
      pixels.set(filtered.subarray(pos + 1, pos + stride + 1), y * stride);
    }
  }
}

export function writePng(g: Geometry, pixels: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(g.size);
  transfer(g, bytes, pixels, true);
  return bytes;
}

export function readPng(g: Geometry, bytes: Uint8Array): Uint8Array {
  const pixels = new Uint8Array(g.frameSize);
  transfer(g, bytes, pixels, false);
  return pixels;
}
