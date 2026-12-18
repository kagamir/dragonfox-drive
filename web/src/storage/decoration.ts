import { pngGeometry, readPng, writePng } from "./png";

/** Physical storage for already authenticated ciphertext. The encrypted catalog
 * records byte budgets, never file names, offsets or lengths in carrier pixels. */
export type Carrier = "raw" | "png" | "bmp" | "avi" | "pdf";
export interface DecorationPolicy {
  flat?: boolean;
  shape: boolean;
  meanKiB: number;
  stdKiB: number;
  minKiB?: number;
  maxKiB?: number;
  carrier: Carrier;
  dense?: boolean;
}

export const MIN_KIB = 64;
export const MAX_KIB = 4096;
export const MAX_STD_KIB = 2048;
const MIN = MIN_KIB * 1024;
const MAX = MAX_KIB * 1024;
const FORMATS = {
  raw: { overhead: 0, ext: "", mime: "application/octet-stream" },
  png: { overhead: 63, ext: ".png", mime: "image/png" },
  bmp: { overhead: 54, ext: ".bmp", mime: "image/bmp" },
  avi: { overhead: 424, ext: ".avi", mime: "video/x-msvideo" },
  pdf: { overhead: 1280, ext: ".pdf", mime: "application/pdf" },
};

export function defaultPolicy(): DecorationPolicy {
  return { flat: false, shape: false, meanKiB: 1024, stdKiB: 256, minKiB: MIN_KIB, maxKiB: MAX_KIB, carrier: "raw" };
}

export function hasCustomBounds(p?: DecorationPolicy): boolean {
  return (p?.minKiB ?? MIN_KIB) !== MIN_KIB || (p?.maxKiB ?? MAX_KIB) !== MAX_KIB;
}

function format(carrier: Carrier) {
  if (typeof carrier !== "string" || !Object.prototype.hasOwnProperty.call(FORMATS, carrier)) throw new Error("Invalid carrier.");
  return FORMATS[carrier];
}
export const extension = (carrier: Carrier) => format(carrier).ext;
export const contentType = (carrier: Carrier) => format(carrier).mime;

export function validateDensity(carrier: Carrier, dense = false): void {
  format(carrier);
  if (typeof dense !== "boolean" || (carrier === "raw" && dense)) {
    throw new Error("Invalid storage density.");
  }
}

export function hasValidSizes(p: DecorationPolicy): boolean {
  const { minKiB = MIN_KIB, maxKiB = MAX_KIB, meanKiB, stdKiB } = p;
  return Number.isInteger(minKiB) && Number.isInteger(maxKiB) && Number.isInteger(meanKiB) &&
    MIN_KIB <= minKiB && minKiB <= meanKiB && meanKiB <= maxKiB && maxKiB <= MAX_KIB &&
    Number.isInteger(stdKiB) && stdKiB >= 0 && stdKiB <= MAX_STD_KIB;
}

export function validatePolicy(p: DecorationPolicy): void {
  if (!p || typeof p.shape !== "boolean" || (p.flat !== undefined && typeof p.flat !== "boolean") || !hasValidSizes(p)) {
    throw new Error("Invalid storage decoration settings.");
  }
  validateDensity(p.carrier, p.dense);
  if (isRangeTooNarrow(p)) throw new Error("No complete media object fits the selected size range.");
}

export function isRangeTooNarrow(p: DecorationPolicy): boolean {
  const { minKiB = MIN_KIB, maxKiB = MAX_KIB } = p;
  return p.shape && p.carrier !== "raw" && geometry(p.carrier, maxKiB * 1024).size < minKiB * 1024;
}

/** First budget whose whole rows satisfy the lower bound of a validated policy.
 * Both densities produce the same object size for a given budget. */
export function minimumTarget(p: DecorationPolicy): number {
  const min = (p.minKiB ?? MIN_KIB) * 1024;
  if (p.carrier === "raw") return min;
  let low = min, high = (p.maxKiB ?? MAX_KIB) * 1024;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (geometry(p.carrier, mid).size < min) low = mid + 1;
    else high = mid;
  }
  return low;
}

function sampleBytes(min: number, max: number, mean: number, std: number): number {
  if (std === 0 || min === max) return mean;
  const pair = new Uint32Array(2);
  for (;;) {
    crypto.getRandomValues(pair);
    if (max - min <= 2 * std) {
      // A uniform proposal stays efficient even for a 1 KiB interval at σ = 2048 KiB.
      // Give each integer byte count, including both endpoints, equal weight.
      const bucket = Math.floor(2 ** 32 / (max - min + 1));
      const x = min + Math.floor(pair[0] / bucket);
      if (x > max) continue;
      const z = (x - mean) / std;
      if (pair[1] / 2 ** 32 < Math.exp(-0.5 * z * z)) return x;
    } else {
      const z = Math.sqrt(-2 * Math.log((pair[0] + 1) / 2 ** 32)) * Math.cos(2 * Math.PI * pair[1] / 2 ** 32);
      const target = Math.round(mean + std * z);
      if (target >= min && target <= max) return target;
    }
  }
}

export function sampleTarget(p: DecorationPolicy, remaining: number): number {
  validatePolicy(p);
  if (!Number.isSafeInteger(remaining) || remaining < 1) throw new Error("Invalid remaining size.");
  if (!p.shape) {
    // Leave space for row alignment and the container. Plain, unshaped
    // ciphertext bypasses this codec entirely and retains its original path.
    const bytes = p.carrier === "raw" ? remaining : remaining * (p.dense ? 1 : 2) + 16384;
    return Math.min(MAX, Math.max(MIN, bytes));
  }
  const min = (p.minKiB ?? MIN_KIB) * 1024;
  const max = (p.maxKiB ?? MAX_KIB) * 1024;
  const target = sampleBytes(min, max, p.meanKiB * 1024, p.stdKiB * 1024);
  return p.carrier !== "raw" && geometry(p.carrier, target).size < min ? minimumTarget(p) : target;
}

/** A whole scanline per frame is the smallest size increment. Both densities
 * share the same 24-bit raster and differ only in capacity. */
export function geometry(carrier: Carrier, target: number, dense = false) {
  validateDensity(carrier, dense);
  if (!Number.isSafeInteger(target) || target < MIN || target > MAX) throw new Error("Invalid storage target.");
  if (carrier === "png") return pngGeometry(target, dense);
  if (carrier === "raw") return { size: target, capacity: target, width: 0, height: 0, frames: 0, frameSize: 0 };
  const { overhead } = FORMATS[carrier];
  const frames = carrier === "avi" ? 8 : 1;
  const width = 4 * Math.floor(Math.sqrt((target - overhead) / (3 * frames)) / 4);
  const height = Math.floor((target - overhead) / (width * 3 * frames));
  const frameSize = width * height * 3;
  const capacity = frameSize * frames / (dense ? 1 : 2);
  return { size: overhead + frameSize * frames, capacity, width, height, frames, frameSize };
}
type Layout = ReturnType<typeof geometry>;

function ascii(bytes: Uint8Array, at: number, text: string) {
  for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
}

function bitmapInfo(view: DataView, offset: number, g: Layout) {
  view.setUint32(offset, 40, true);
  view.setUint32(offset + 4, g.width, true);
  view.setUint32(offset + 8, g.height, true);
  view.setUint16(offset + 12, 1, true);
  view.setUint16(offset + 14, 24, true);
  view.setUint32(offset + 20, g.frameSize, true);
}

function avi(bytes: Uint8Array, g: Layout) {
  const view = new DataView(bytes.buffer);
  const word = (at: number, n: number) => view.setUint32(at, n, true);
  const fps = 4;
  ascii(bytes, 0, "RIFF");
  word(4, bytes.length - 8);
  ascii(bytes, 8, "AVI LIST");
  word(16, 192);
  ascii(bytes, 20, "hdrlavih");
  word(28, 56);
  word(32, 1_000_000 / fps);
  word(36, (g.frameSize + 8) * fps);
  word(44, 0x10); // AVIF_HASINDEX
  word(48, g.frames);
  word(56, 1);
  word(60, g.frameSize);
  word(64, g.width);
  word(68, g.height);
  ascii(bytes, 88, "LIST");
  word(92, 116);
  ascii(bytes, 96, "strlstrh");
  word(104, 56);
  ascii(bytes, 108, "vidsDIB ");
  word(128, 1);
  word(132, fps);
  word(140, g.frames);
  word(144, g.frameSize);
  word(148, 0xffffffff);
  view.setUint16(160, g.width, true);
  view.setUint16(162, g.height, true);
  ascii(bytes, 164, "strf");
  word(168, 40);
  bitmapInfo(view, 172, g);
  ascii(bytes, 212, "LIST");
  const movieSize = g.frames * (g.frameSize + 8);
  word(216, 4 + movieSize);
  ascii(bytes, 220, "movi");
  const index = 224 + movieSize;
  ascii(bytes, index, "idx1");
  word(index + 4, 16 * g.frames);
  for (let i = 0; i < g.frames; i++) {
    const offset = i * (8 + g.frameSize);
    ascii(bytes, 224 + offset, "00db");
    word(228 + offset, g.frameSize);
    const entry = index + 8 + i * 16;
    ascii(bytes, entry, "00db");
    word(entry + 4, 0x10);
    word(entry + 8, 4 + offset);
    word(entry + 12, g.frameSize);
  }
}

function pdf(bytes: Uint8Array, g: Layout) {
  // ASCII syntax, one unfiltered DeviceRGB image painted over the whole page.
  // Align the image with whitespace in the dictionary, never bytes after EOF.
  let header = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  function object(body: string) {
    offsets.push(header.length);
    header += offsets.length + " 0 obj\n" + body + "\nendobj\n";
  }
  object("<< /Type /Catalog /Pages 2 0 R >>");
  object("<< /Type /Pages /Count 1 /Kids [3 0 R] >>");
  object("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 512 512] /Resources << /XObject << /Im 5 0 R >> >> /Contents 4 0 R >>");
  const commands = "q 512 0 0 512 0 0 cm /Im Do Q\n";
  object("<< /Length " + commands.length + " >>\nstream\n" + commands + "endstream");
  offsets.push(header.length);
  header += "5 0 obj\n<< /Type /XObject /Subtype /Image /Width " + g.width + " /Height " + g.height
    + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length " + g.frameSize;
  const begin = " >>\nstream\n";
  ascii(bytes, 0, header.padEnd(1024 - begin.length) + begin);
  const end = "\nendstream\nendobj\n";
  const xref = 1024 + g.frameSize + end.length;
  let table = end + "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) table += String(offset).padStart(10, "0") + " 00000 n \n";
  table += "trailer\n<< /Size 6 /Root 1 0 R >>";
  const eof = "\nstartxref\n" + xref + "\n%%EOF\n";
  ascii(bytes, 1024 + g.frameSize, table.padEnd(256 - eof.length) + eof);
}

function pixelOffset(carrier: Carrier, g: Layout, frame: number): number {
  if (carrier === "png") return 0; // Already unpacked into RGB rows.
  if (carrier === "bmp") return 54;
  if (carrier === "pdf") return 1024;
  return 232 + frame * (g.frameSize + 8);
}

function fillRandom(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
}

/** Render a changing sky above layered ridges. The cover is independent of the
 * user's original media. Each channel's low nibble holds ciphertext or noise. */
function landscape(out: Uint8Array, carrier: Carrier, g: Layout, payload: Uint8Array) {
  const seed = crypto.getRandomValues(new Uint8Array(3));
  const phase = seed[0] / 40;
  const sunX = .22 + seed[1] / 460;
  const sunY = .18 + seed[2] / 1000;
  const rgb = carrier === "pdf" || carrier === "png";
  let nibble = 0;
  for (let frame = 0; frame < g.frames; frame++) {
    let at = pixelOffset(carrier, g, frame);
    const t = frame * Math.PI / 4;
    const ridges = new Float32Array(g.width * 3);
    for (let x = 0; x < g.width; x++) {
      for (let k = 0; k < 3; k++) {
        const u = (x / g.width + 0.03 * Math.sin(t) * (k + 1)) * (8 + k * 2) + phase + k * 5;
        ridges[x * 3 + k] = .54 + .15 * k + .08 * Math.sin(u) + .035 * Math.cos(2.1 * u) + .012 * Math.sin(7 * u);
      }
    }
    for (let y = 0; y < g.height; y++) {
      const v = (rgb ? y : g.height - 1 - y) / g.height;
      const dy = v - sunY - .035 * Math.cos(t);
      for (let x = 0; x < g.width; x++) {
        const dx = x / g.width - sunX;
        let r = 72 + v * 270, green = 111 + v * 135, b = 190 - v * 85;
        if (v > ridges[x * 3 + 2]) { r = 20; green = 42; b = 68; }
        else if (v > ridges[x * 3 + 1]) { r = 44; green = 77; b = 99; }
        else if (v > ridges[x * 3]) { r = 101; green = 111; b = 136; }
        else if (dx * dx + dy * dy < .008) { r = 248; green = 231; b = 183; }
        out[at++] = rgb ? r : b;
        out[at++] = green;
        out[at++] = rgb ? b : r;
      }
    }
    for (let i = at - g.frameSize; i < at; i++, nibble++) {
      const byte = payload[nibble >> 1];
      out[i] = (out[i] & 0xf0) | ((nibble & 1) ? byte & 15 : byte >> 4);
    }
  }
}

export function encodePart(carrier: Carrier, target: number, data: Uint8Array, dense = false): Uint8Array {
  const g = geometry(carrier, target, dense);
  if (data.length < 1 || data.length > g.capacity) throw new Error("Invalid piece length.");
  let payload = data;
  if (data.length < g.capacity || carrier === "raw") {
    payload = new Uint8Array(g.capacity);
    payload.set(data);
    fillRandom(payload.subarray(data.length));
  }
  if (carrier === "raw") return payload;
  if (carrier === "png") {
    if (dense) return writePng(g, payload);
    const pixels = new Uint8Array(g.frameSize);
    landscape(pixels, carrier, g, payload);
    return writePng(g, pixels);
  }
  const out = new Uint8Array(g.size);
  if (carrier === "bmp") {
    const view = new DataView(out.buffer);
    ascii(out, 0, "BM");
    view.setUint32(2, g.size, true);
    view.setUint32(10, 54, true);
    bitmapInfo(view, 14, g);
  } else if (carrier === "avi") avi(out, g);
  else pdf(out, g);
  if (dense) {
    // Copy only pixel bytes, skipping the frame headers in AVI.
    for (let f = 0; f < g.frames; f++) {
      out.set(payload.subarray(f * g.frameSize, (f + 1) * g.frameSize), pixelOffset(carrier, g, f));
    }
  } else landscape(out, carrier, g, payload);
  return out;
}

/** Pixels are addressed solely by the authenticated catalog. Never interpret
 * arbitrary provider-controlled dimensions, PDF operators or RIFF offsets. */
export function decodePart(carrier: Carrier, target: number, bytes: Uint8Array, length: number, dense = false): Uint8Array {
  const g = geometry(carrier, target, dense);
  if (bytes.length !== g.size || !Number.isSafeInteger(length) || length < 1 || length > g.capacity) {
    throw new Error("Invalid storage piece size.");
  }
  if (carrier === "raw") return bytes.slice(0, length);
  if (carrier === "png") bytes = readPng(g, bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const matches = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
    return true;
  };
  if ((carrier === "bmp" && (!matches(0, "BM") || view.getUint32(2, true) !== g.size || view.getUint32(10, true) !== 54)) ||
      (carrier === "pdf" && !matches(0, "%PDF-")) ||
      (carrier === "avi" && (!matches(0, "RIFF") || view.getUint32(4, true) !== g.size - 8 ||
        !matches(8, "AVI ") || !matches(220, "movi") || !matches(bytes.length - 136, "idx1")))) {
    throw new Error("Invalid storage carrier.");
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (let f = 0; f < g.frames; f++) {
    const start = pixelOffset(carrier, g, f);
    if (carrier === "avi" && (!matches(start - 8, "00db") || view.getUint32(start - 4, true) !== g.frameSize)) {
      throw new Error("Invalid video frame.");
    }
    if (dense) {
      const used = Math.min(g.frameSize, length - offset);
      out.set(bytes.subarray(start, start + used), offset);
      offset += used;
      continue;
    }
    for (let i = start; i < start + g.frameSize && offset < length; i += 2) {
      out[offset++] = ((bytes[i] & 15) << 4) | (bytes[i + 1] & 15);
    }
  }
  return out;
}
