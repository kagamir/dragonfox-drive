import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  contentType, decodePart, defaultPolicy, encodePart, extension, geometry, hasCustomBounds, hasValidSizes,
  isRangeTooNarrow, minimumTarget, sampleTarget, validatePolicy, type Carrier, type DecorationPolicy,
} from "./decoration";

const carriers = ["raw", "png", "bmp", "avi", "pdf"] as const;
const text = (data: Uint8Array, from: number, size: number) =>
  new TextDecoder().decode(data.subarray(from, from + size));

const randomPair = (x: number, y: number) => (array: ArrayBufferView | null) => {
  if (!(array instanceof Uint32Array)) throw new Error("Expected a pair of 32-bit samples.");
  array.set([x, y]);
  return array;
};

describe("size shaping bounds", () => {
  const legacy = { shape: true, carrier: "raw" as const, meanKiB: 1024, stdKiB: 256 };

  it("accepts legacy policies while validating each supplied limit without coercion", () => {
    expect(defaultPolicy()).toMatchObject({ minKiB: 64, maxKiB: 4096, flat: false });
    expect(hasCustomBounds()).toBe(false);
    expect(hasCustomBounds(defaultPolicy())).toBe(false);
    expect(hasCustomBounds(legacy)).toBe(false);
    for (const p of [legacy, { ...legacy, minKiB: 1024 }, { ...legacy, maxKiB: 1024 }]) {
      expect(hasValidSizes(p)).toBe(true);
      expect(hasCustomBounds(p)).toBe(p !== legacy);
      expect(() => validatePolicy(p)).not.toThrow();
    }
    for (const change of [{ minKiB: 63 }, { maxKiB: 4097 }, { minKiB: 1025 }, { maxKiB: 1023 },
      { minKiB: "128" }, { maxKiB: null }, { minKiB: null }, { maxKiB: Infinity }, { minKiB: NaN },
      { minKiB: 500.5 }, { maxKiB: 2000.5 }, { minKiB: 1024, maxKiB: 256 }]) {
      const p = { ...legacy, ...change } as DecorationPolicy;
      expect(hasValidSizes(p)).toBe(false);
      expect(() => sampleTarget(p, 1)).toThrow();
    }
  });

  it("checks physical feasibility separately from numeric bounds and ignores limits when unshaped", () => {
    const p = { ...legacy, carrier: "avi" as const, minKiB: 64, maxKiB: 65, meanKiB: 65 };
    expect(hasValidSizes(p)).toBe(true);
    expect(isRangeTooNarrow(p)).toBe(true);
    expect(() => sampleTarget(p, 1)).toThrow("No complete media object");
    expect(isRangeTooNarrow({ ...p, maxKiB: 66 })).toBe(false);
    expect(isRangeTooNarrow({ ...p, shape: false })).toBe(false);
    expect(sampleTarget({ ...p, shape: false }, 100000)).toBe(216384);
  });

  it("allows exactly representable single sizes without consuming randomness", () => {
    const mock = vi.spyOn(crypto, "getRandomValues");
    try {
      for (const carrier of ["raw", "pdf"] as const) {
        const p = { ...legacy, carrier, minKiB: 80, meanKiB: 80, maxKiB: 80 };
        expect(sampleTarget(p, 1)).toBe(81920);
        expect(geometry(carrier, 81920).size).toBe(81920);
      }
      expect(mock).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
    }
  });

  it("rejects a low-density proposal and samples a narrow interval without clipping", () => {
    const p = { ...legacy, minKiB: 1024, maxKiB: 1025, stdKiB: 1 };
    const lastBucket = 1024 * Math.floor(2 ** 32 / 1025);
    const mock = vi.spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(randomPair(2 ** 32 - 1, 0))
      .mockImplementationOnce(randomPair(lastBucket, 2 ** 32 - 1))
      .mockImplementationOnce(randomPair(2 ** 31, 0))
      .mockImplementationOnce(randomPair(2 ** 30, 0))
      .mockImplementationOnce(randomPair(0, 0))
      .mockImplementationOnce(randomPair(lastBucket, 0));
    try {
      expect(sampleTarget(p, 1)).toBe(1024 * 1024 + 512);
      expect(sampleTarget({ ...p, meanKiB: 1025, stdKiB: 2048 }, 1)).toBe(1024 * 1024 + 256);
      expect(sampleTarget(p, 1)).toBe(1024 * 1024);
      expect(sampleTarget(p, 1)).toBe(1025 * 1024);
      expect(mock).toHaveBeenCalledTimes(6);
    } finally {
      mock.mockRestore();
    }
  });

  it.each(carriers)("keeps actual %s objects inside both limits after row alignment", carrier => {
    const p = { ...legacy, carrier, minKiB: 128, maxKiB: 144, meanKiB: 128, stdKiB: 0 };
    const min = p.minKiB * 1024, max = p.maxKiB * 1024;
    for (const dense of carrier === "raw" ? [false] : [false, true]) {
      const target = sampleTarget({ ...p, dense }, 1);
      expect(target).toBe(minimumTarget(p));
      if (target > min) expect(geometry(carrier, target - 1, dense).size).toBeLessThan(min);
      const object = encodePart(carrier, target, Uint8Array.of(52), dense);
      expect(object.length).toBeGreaterThanOrEqual(min);
      expect(object.length).toBeLessThanOrEqual(max);
      expect(decodePart(carrier, target, object, 1, dense)).toEqual(Uint8Array.of(52));
      for (const stdKiB of [0, 1, 2048]) {
        for (const meanKiB of [128, 144]) {
          const budget = sampleTarget({ ...p, dense, stdKiB, meanKiB }, 1);
          expect(geometry(carrier, budget, dense).size).toBeGreaterThanOrEqual(min);
          expect(budget).toBeLessThanOrEqual(max);
        }
      }
    }
  });
});

describe("physical storage layout", () => {
  it("rejects malformed settings and unauthenticated allocation sizes", () => {
    for (const change of [{ shape: 0 }, { flat: null }, { flat: 1 }, { flat: "false" },
      { carrier: "toString" }, { meanKiB: 63 }, { dense: true },
      { carrier: "png", dense: null }, { carrier: "bmp", dense: 0 }, { carrier: "pdf", dense: "false" },
      { stdKiB: NaN }, { stdKiB: 2049 }, { meanKiB: 0.5 }, { meanKiB: 4097 }]) {
      expect(() => validatePolicy({ ...defaultPolicy(), ...change } as ReturnType<typeof defaultPolicy>)).toThrow();
    }
    for (const n of [0, 65535, NaN, Infinity, 65536.2, 4194305]) expect(() => geometry("raw", n)).toThrow();
    expect(() => geometry("constructor" as Carrier, 65536)).toThrow();
    expect(() => geometry("raw", 65536, true)).toThrow();
    expect(() => encodePart("bmp", 65536, new Uint8Array(65536))).toThrow();
  });

  it("reduces unshaped dense budgets and preserves fixed targets", () => {
    const policy = { ...defaultPolicy(), carrier: "png" as const };
    const dense = { ...policy, dense: true };
    expect(sampleTarget(policy, 100000)).toBe(216384);
    expect(sampleTarget(dense, 100000)).toBe(116384);
    expect(sampleTarget(dense, 1)).toBe(65536);
    expect(sampleTarget(dense, 4194320)).toBe(4194304);
    expect(sampleTarget({ ...dense, shape: true, stdKiB: 0 }, 100000)).toBe(1048576);
  });

  it("uses rejection sampling at the boundaries and supports a zero standard deviation", () => {
    const p = { ...defaultPolicy(), shape: true, meanKiB: 64, stdKiB: 256 };
    const mock = vi.spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(randomPair(2 ** 31 - 1, 2 ** 31))
      .mockImplementationOnce(randomPair(2 ** 31 - 1, 0));
    try {
      expect(sampleTarget(p, 128)).toBe(Math.round(65536 + 256 * 1024 * Math.sqrt(2 * Math.log(2))));
      expect(sampleTarget({ ...p, stdKiB: 0 }, 128)).toBe(65536);
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      mock.mockRestore();
    }
  });

  it("keeps Android-compatible byte counts at the smallest allowed target", () => {
    expect(carriers.map(c => geometry(c, 65536).size)).toEqual([65536, 65451, 65286, 65320, 65216]);
    expect(carriers.map(c => geometry(c, 65536).capacity)).toEqual([65536, 32616, 32616, 32448, 31968]);
    expect(carriers.map(extension)).toEqual(["", ".png", ".bmp", ".avi", ".pdf"]);
    expect(carriers.map(contentType)).toEqual(["application/octet-stream", "image/png", "image/bmp", "video/x-msvideo", "application/pdf"]);
  });

  it.each(carriers)("recovers partial and full %s pieces, including all video frames", carrier => {
    for (const target of [65536, 1000003, 4194304]) {
      const g = geometry(carrier, target);
      expect(g.size).toBeLessThanOrEqual(target);
      expect(target - g.size).toBeLessThan(Math.max(1, g.width * 3 * g.frames + (carrier === "png" ? 6 : 0)));
      const payload = new Uint8Array(g.capacity);
      for (let i = 0; i < payload.length; i++) payload[i] = i * 177;
      const bytes = encodePart(carrier, target, payload);
      expect(bytes.length).toBe(g.size);
      expect(Buffer.compare(payload, decodePart(carrier, target, bytes, payload.length))).toBe(0);
      expect(() => decodePart(carrier, target, bytes.subarray(1), 1)).toThrow();
      if (carrier !== "raw") {
        bytes[0] ^= 1;
        expect(() => decodePart(carrier, target, bytes, 1)).toThrow();
      }
      const one = new Uint8Array([0x4d]);
      const padded = encodePart(carrier, target, one);
      expect(padded.length).toBe(g.size);
      expect(decodePart(carrier, target, padded, 1)).toEqual(one);
    }
  });

  it.each(["png", "bmp", "avi", "pdf"] as const)("fills every %s color sample in dense mode", carrier => {
    for (const target of [65536, 1000003, 4194304]) {
      const normal = geometry(carrier, target);
      const g = geometry(carrier, target, true);
      expect(g).toEqual({ ...normal, capacity: normal.capacity * 2 });
      expect(g.capacity).toBe(g.width * g.height * 3 * g.frames);
      const source = new Uint8Array(g.capacity);
      for (let i = 0; i < source.length; i++) source[i] = i * 177 + (i >> 8);
      const bytes = encodePart(carrier, target, source, true);
      expect(bytes.length).toBe(g.size);
      expect(Buffer.compare(source, decodePart(carrier, target, bytes, source.length, true))).toBe(0);
      expect(() => decodePart(carrier, target, bytes, source.length)).toThrow();
      expect(() => encodePart(carrier, target, source)).toThrow();
      // Check the entire raster independently of the storage decoder.
      if (carrier === "png") {
        const raster = inflateSync(bytes.subarray(41, 41 + new DataView(bytes.buffer).getUint32(33)));
        const stride = g.width * 3;
        for (let row = 0; row < g.height; row++) {
          const pos = row * (stride + 1);
          expect(raster[pos]).toBe(0);
          expect(raster.compare(source, row * stride, (row + 1) * stride, pos + 1, pos + 1 + stride)).toBe(0);
        }
      } else {
        for (let f = 0; f < g.frames; f++) {
          const pos = carrier === "bmp" ? 54 : carrier === "pdf" ? 1024 : 232 + f * (8 + g.frameSize);
          expect(Buffer.compare(bytes.subarray(pos, pos + g.frameSize), source.subarray(f * g.frameSize, (f + 1) * g.frameSize))).toBe(0);
        }
      }
      const partial = source.subarray(0, Math.floor(g.capacity / 2) + 1);
      const padded = encodePart(carrier, target, partial, true);
      expect(padded.length).toBe(g.size);
      expect(Buffer.compare(partial, decodePart(carrier, target, padded, partial.length, true))).toBe(0);
      padded[0] ^= 1;
      expect(() => decodePart(carrier, target, padded, partial.length, true)).toThrow();
    }
  });

  it("stores only RGB scanlines in a standard PNG stream, including DEFLATE block boundaries", () => {
    const target = 1048576;
    const g = geometry("png", target);
    const source = new Uint8Array(g.capacity);
    for (let i = 0; i < source.length; i++) source[i] = i * 177;
    const png = encodePart("png", target, source);
    const view = new DataView(png.buffer);
    expect(text(png, 12, 4)).toBe("IHDR");
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([g.width, g.height]);
    expect(text(png, 37, 4)).toBe("IDAT");
    expect(text(png, png.length - 8, 4)).toBe("IEND");
    const raster = inflateSync(png.subarray(41, 41 + view.getUint32(33)));
    const stride = 3 * g.width + 1;
    expect(raster.length).toBe(stride * g.height);
    const result = new Uint8Array(g.capacity);
    let next = 0;
    for (let row = 0; row < g.height; row++) {
      const start = stride * row;
      expect(raster[start]).toBe(0);
      for (let i = start + 1; i < start + stride; i += 2) {
        result[next++] = ((raster[i] & 15) << 4) | (raster[i + 1] & 15);
      }
    }
    expect(Buffer.compare(result, source)).toBe(0);
    for (const pos of [16, 33, 44, 49, png.length - 18, png.length - 1]) {
      const bad = png.slice();
      bad[pos] ^= 1;
      expect(() => decodePart("png", target, bad, result.length)).toThrow();
    }
  });

  it("embeds the payload in sample values and ends each container at its real boundary", () => {
    const sample = Uint8Array.of(0xad, 0x01, 0xfe);
    for (const [carrier, start] of [["bmp", 54], ["avi", 232], ["pdf", 1024]] as const) {
      const data = encodePart(carrier, 65536, sample);
      expect(Array.from(data.slice(start, start + 6), n => n & 15)).toEqual([10, 13, 0, 1, 15, 14]);
      if (carrier === "pdf") {
        expect(text(data, start - 7, 7)).toBe("stream\n");
        expect(text(data, data.length - 6, 6)).toBe("%%EOF\n");
        const xref = Number(text(data, data.length - 48, 48).match(/startxref\n(\d+)/)?.[1]);
        expect(text(data, xref, 4)).toBe("xref");
      } else if (carrier === "avi") {
        expect(new DataView(data.buffer).getUint32(4, true) + 8).toBe(data.length);
        expect(text(data, data.length - 136, 4)).toBe("idx1");
      } else {
        expect(new DataView(data.buffer).getUint32(2, true)).toBe(data.length);
        expect(new DataView(data.buffer).getUint32(34, true)).toBe(data.length - 54);
      }
    }
  });
});
