import { parse } from "exifr";

export type CameraData = Partial<Record<
  "camera" | "lens" | "focalLength" | "aperture" | "shutter" | "sensitivity" | "captured", string
>>;

const tags = ["Make", "Model", "LensMake", "LensModel", "FocalLength", "FNumber", "ExposureTime", "ISO", "DateTimeOriginal"];

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 180) : "";
}

function product(make: unknown, model: unknown) {
  const brand = text(make);
  const name = text(model);
  return name.toLowerCase().startsWith(brand.toLowerCase()) ? name : [brand, name].filter(Boolean).join(" ");
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

const rounded = (n: number) => String(Number(n.toPrecision(4)));

async function readTags(bytes: Uint8Array, pick: string[]): Promise<Record<string, unknown>> {
  if (bytes.length < 4) return {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const magic = view.getUint32(0);
  if (!(magic >>> 16 === 0xffd8 || magic === 0x49492a00 ||
      magic === 0x4d4d002a || (bytes.length >= 12 && view.getUint32(4) === 0x66747970))) {
    return {};
  }
  return await parse(bytes, { pick, reviveValues: false, gps: false, xmp: false, icc: false,
    iptc: false, ifd1: false, makerNote: false, userComment: false }) ?? {};
}

export async function readCameraData(bytes: Uint8Array): Promise<CameraData> {
  const raw = await readTags(bytes, tags);
  const result: CameraData = {};
  const camera = product(raw.Make, raw.Model);
  const lens = product(raw.LensMake, raw.LensModel);
  const focal = positive(raw.FocalLength);
  const f = positive(raw.FNumber);
  const sec = positive(raw.ExposureTime);
  const iso = positive(raw.ISO);
  const date = text(raw.DateTimeOriginal);
  if (camera) result.camera = camera;
  if (lens) result.lens = lens;
  if (focal) result.focalLength = rounded(focal) + " mm";
  if (f) result.aperture = "ƒ/" + rounded(f);
  if (sec) result.shutter = sec <= .5 ? "1/" + rounded(1 / sec) + " s" : rounded(sec) + " s";
  if (iso) result.sensitivity = rounded(iso);
  if (date) result.captured = date.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
  return result;
}

async function exifBytes(source: Blob | Uint8Array, limit: number, maxChunks = Infinity): Promise<Uint8Array | undefined> {
  const length = source instanceof Uint8Array ? source.length : source.size;
  if (length < 12) return;
  const slice = async (start: number, end: number) => source instanceof Uint8Array
    ? source.subarray(start, end) : new Uint8Array(await source.slice(start, end).arrayBuffer());
  const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const head = view(await slice(0, 12));
  const webp = head.getUint32(0) === 0x52494646 && head.getUint32(8) === 0x57454250;
  const png = head.getUint32(0) === 0x89504e47 && head.getUint32(4) === 0x0d0a1a0a;
  if (!webp && !png) return slice(0, limit);

  // Both formats may store EXIF *after* compressed pixels. Seek from header to
  // header and read only the tagged segment, regardless of the size of the image.
  let offset = webp ? 12 : 8;
  for (let i = 0; i < maxChunks && offset + 8 <= length; i++) {
    const chunk = view(await slice(offset, offset + 8));
    const size = webp ? chunk.getUint32(4, true) : chunk.getUint32(0);
    const type = chunk.getUint32(webp ? 0 : 4);
    const start = offset + 8;
    if (start + size > length) throw new Error("Truncated image chunk");
    if (type === (webp ? 0x45584946 : 0x65584966)) {
      if (size > limit) throw new Error("EXIF segment exceeds read limit");
      const bytes = await slice(start, start + size);
      const withPrefix = bytes.length >= 6 && [69, 120, 105, 102, 0, 0].every((n, i) => bytes[i] === n);
      return withPrefix ? bytes.subarray(6) : bytes;
    }
    offset = start + size + (webp ? size % 2 : 4);
  }
}

export async function readCameraBlob(blob: Blob): Promise<CameraData> {
  const bytes = await exifBytes(blob, 4 * 1024 * 1024);
  return bytes ? readCameraData(bytes) : {};
}

/** Preserve the camera's original time independently of file creation or modification. */
export async function readCaptureTime(source: Blob | Uint8Array): Promise<string | undefined> {
  try {
    const bytes = await exifBytes(source, 256 * 1024, 128);
    if (!bytes) return;
    const raw = await readTags(bytes, ["DateTimeOriginal", "OffsetTimeOriginal", "SubSecTimeOriginal"]);
    const date = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(text(raw.DateTimeOriginal));
    if (!date || date[1] === "0000") return;
    const wall = `${date[1]}-${date[2]}-${date[3]}T${date[4]}`;
    // Date.parse normalizes impossible dates such as February 30 or 24:00.
    if (new Date(wall + "Z").toJSON()?.slice(0, 19) !== wall) return;
    const offset = text(raw.OffsetTimeOriginal);
    if (offset && !/^(?:Z|[+-](?:(?:0\d|1[0-7]):[0-5]\d|18:00))$/.test(offset)) return;
    const fraction = text(raw.SubSecTimeOriginal);
    const millis = /^\d+$/.test(fraction) ? fraction.slice(0, 3).padEnd(3, "0") : "000";
    // Cameras without an offset record local wall time. Interpret that time on the uploading device.
    return new Date(`${wall}.${millis}${offset}`).toJSON() ?? undefined;
  } catch {
    // Incomplete or unsupported metadata must not prevent uploading the original.
    return undefined;
  }
}
