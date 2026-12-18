//! Storage-only encoding. The client still authenticates the original ciphertext.
//! Each object is independent; neither the original lengths nor a list of pieces
//! needs to be embedded in the media. Keep container offsets in sync with
//! web/src/storage/decoration.ts and the Android codec.
use anyhow::{ensure, Result};
use rand::{thread_rng, Rng};
use serde::{Deserialize, Serialize};

const fn default_min_kib() -> u32 {
    64
}

const fn default_max_kib() -> u32 {
    4096
}

fn is_default_min(kib: &u32) -> bool {
    *kib == default_min_kib()
}

fn is_default_max(kib: &u32) -> bool {
    *kib == default_max_kib()
}

const MIN: usize = default_min_kib() as usize * 1024;
const MAX: usize = default_max_kib() as usize * 1024;
const FRAMES: usize = 8;
const PDF_HEADER: usize = 1024;
const PDF_TRAILER: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Carrier {
    Raw,
    Bmp,
    Png,
    Avi,
    Pdf,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub flat: bool,
    pub shape: bool,
    #[serde(rename = "meanKiB")]
    pub mean_kib: u32,
    #[serde(rename = "stdKiB")]
    pub std_kib: u32,
    #[serde(
        rename = "minKiB",
        default = "default_min_kib",
        skip_serializing_if = "is_default_min"
    )]
    pub min_kib: u32,
    #[serde(
        rename = "maxKiB",
        default = "default_max_kib",
        skip_serializing_if = "is_default_max"
    )]
    pub max_kib: u32,
    pub carrier: Carrier,
    // Old policies and immutable object maps use the low nibble of each sample.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dense: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            flat: false,
            shape: false,
            mean_kib: 1024,
            std_kib: 256,
            min_kib: default_min_kib(),
            max_kib: default_max_kib(),
            carrier: Carrier::Raw,
            dense: false,
        }
    }
}

impl Policy {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.min_kib >= default_min_kib()
                && self.max_kib <= default_max_kib()
                && (self.min_kib..=self.max_kib).contains(&self.mean_kib)
                && self.std_kib <= 2048,
            "invalid storage size distribution"
        );
        ensure!(
            !self.dense || self.carrier != Carrier::Raw,
            "dense encoding requires a media carrier"
        );
        ensure!(
            !self.shape || self.carrier.object_size(self.max_bytes()) >= self.min_bytes(),
            "no complete media object fits within the selected size bounds"
        );
        Ok(())
    }

    fn min_bytes(&self) -> usize {
        self.min_kib as usize * 1024
    }

    fn max_bytes(&self) -> usize {
        self.max_kib as usize * 1024
    }

    pub fn extension(&self) -> &'static str {
        match self.carrier {
            Carrier::Raw => "",
            Carrier::Bmp => ".bmp",
            Carrier::Png => ".png",
            Carrier::Avi => ".avi",
            Carrier::Pdf => ".pdf",
        }
    }

    // For narrow intervals, a uniform proposal avoids waiting for a Gaussian
    // draw in a tiny fraction of the distribution. With the mean in range,
    // acceptance in this branch is always at least exp(-2).
    fn sample(&self, rng: &mut impl Rng) -> usize {
        let mean = f64::from(self.mean_kib) * 1024.;
        let sigma = f64::from(self.std_kib) * 1024.;
        if self.std_kib == 0 || self.min_kib == self.max_kib {
            return mean as usize;
        }
        let bounds = self.min_bytes()..=self.max_bytes();
        if self.max_kib - self.min_kib <= 2 * self.std_kib {
            loop {
                let candidate = rng.gen_range(bounds.clone());
                let z = (candidate as f64 - mean) / sigma;
                if rng.gen::<f64>() < (-0.5 * z * z).exp() {
                    return candidate;
                }
            }
        }
        loop {
            let radius = (-2. * (1. - rng.gen::<f64>()).ln()).sqrt();
            let z = radius * (std::f64::consts::TAU * rng.gen::<f64>()).cos();
            let bytes = (mean + z * sigma).round() as usize;
            if bounds.contains(&bytes) {
                return bytes;
            }
        }
    }

    // The complete object size is a nondecreasing staircase. At the lower
    // edge the last whole row can be below the minimum. Find the first budget
    // that fits once per chunk. Validation guarantees the upper edge fits.
    fn minimum_budget(&self) -> usize {
        let mut low = self.min_bytes();
        let mut high = self.max_bytes();
        if self.carrier == Carrier::Raw {
            return low;
        }
        while low < high {
            let middle = (low + high) / 2;
            if self.carrier.object_size(middle) < self.min_bytes() {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        low
    }

    pub fn encode(&self, mut input: &[u8]) -> Result<Vec<Vec<u8>>> {
        self.validate()?;
        if !self.shape && self.carrier == Carrier::Raw {
            return Ok(vec![input.to_vec()]);
        }
        let mut parts = Vec::new();
        let mut rng = thread_rng();
        let samples_per_byte = if self.dense { 1 } else { 2 };
        let minimum = if self.shape {
            self.minimum_budget()
        } else {
            MIN
        };
        loop {
            let budget = if self.shape {
                self.sample(&mut rng).max(minimum)
            } else {
                // Reserve a complete row per frame plus the container.
                input
                    .len()
                    .saturating_mul(samples_per_byte)
                    .saturating_add(16384)
                    .clamp(minimum, MAX)
            };
            let raster = (self.carrier != Carrier::Raw).then(|| self.carrier.raster(budget));
            let capacity = raster
                .as_ref()
                .map_or(budget, |r| r.pixel_bytes() / samples_per_byte);
            let used = input.len().min(capacity);
            let mut payload = vec![0; capacity];
            payload[..used].copy_from_slice(&input[..used]);
            rng.fill(&mut payload[used..]);
            parts.push(match raster {
                None => payload,
                Some(r) => r.embed(&payload, self.dense, &mut rng),
            });
            input = &input[used..];
            if input.is_empty() {
                return Ok(parts);
            }
        }
    }

    pub fn decode(&self, parts: &[Vec<u8>], expected: usize) -> Result<Vec<u8>> {
        self.validate()?;
        ensure!(!parts.is_empty(), "missing storage object");
        if !self.shape && self.carrier == Carrier::Raw {
            ensure!(
                parts.len() == 1 && parts[0].len() == expected,
                "incorrect ciphertext length"
            );
            return Ok(parts[0].clone());
        }
        let fixed = self.shape && (self.std_kib == 0 || self.min_kib == self.max_kib);
        let mean = self.mean_kib as usize * 1024;
        let fixed_budget = fixed.then(|| mean.max(self.minimum_budget()));
        let mut output = Vec::new();
        for (i, part) in parts.iter().enumerate() {
            ensure!(i == 0 || output.len() < expected, "extra storage object");
            // Allow for a partial row omitted during media sizing.
            ensure!(
                (60 * 1024..=MAX).contains(&part.len()),
                "invalid object size"
            );
            // Old policies had no configurable limits. Their first whole
            // raster could be just under 64 KiB, including for a fixed target.
            let legacy = self.min_bytes() == MIN && self.max_bytes() == MAX && part.len() < MIN;
            ensure!(
                !self.shape
                    || legacy
                    || (self.min_bytes()..=self.max_bytes()).contains(&part.len()),
                "object outside storage size bounds"
            );
            let budget = match fixed_budget {
                Some(_) if legacy => mean,
                Some(budget) => budget,
                None => part.len(),
            };
            if self.carrier == Carrier::Raw {
                ensure!(
                    part.len() >= MIN && budget == part.len(),
                    "invalid raw object"
                );
                let used = part.len().min(expected - output.len());
                output.extend_from_slice(&part[..used]);
            } else {
                self.carrier
                    .raster(budget)
                    .extract(part, &mut output, expected, self.dense)?;
            }
        }
        ensure!(output.len() == expected, "incomplete storage objects");
        Ok(output)
    }
}

impl Carrier {
    fn frames(self) -> usize {
        if self == Carrier::Avi {
            FRAMES
        } else {
            1
        }
    }

    fn overhead(self) -> usize {
        match self {
            Carrier::Bmp => 54,
            Carrier::Png => png::OVERHEAD,
            Carrier::Avi => 224 + FRAMES * 8 + 8 + FRAMES * 16,
            Carrier::Pdf => PDF_HEADER + PDF_TRAILER,
            Carrier::Raw => unreachable!(),
        }
    }

    fn object_size(self, budget: usize) -> usize {
        if self == Carrier::Raw {
            return budget;
        }
        let raster = self.raster(budget);
        if self == Carrier::Png {
            png::size(raster.width, raster.height)
        } else {
            self.overhead() + raster.pixel_bytes()
        }
    }

    fn raster(self, budget: usize) -> Raster {
        let area = (budget - self.overhead()) / (3 * self.frames());
        // Multiple-of-four widths avoid BMP/AVI row padding. Choosing the
        // largest square that fits, then adding rows, makes the geometry
        // recoverable from the quantized length without a separate target.
        let mut width = ((area as f64).sqrt() as usize / 4) * 4;
        let mut height = area / width;
        if self == Carrier::Png {
            // Each scanline and each stored DEFLATE block also need headers.
            while png::size(width, width) > budget {
                width -= 4;
            }
            height = (budget - png::OVERHEAD) / (3 * width + 1);
            while png::size(width, height) > budget {
                height -= 1;
            }
        }
        Raster {
            carrier: self,
            width,
            height,
        }
    }
}

struct Raster {
    carrier: Carrier,
    width: usize,
    height: usize,
}

impl Raster {
    fn pixel_bytes(&self) -> usize {
        self.width * self.height * 3 * self.carrier.frames()
    }

    fn container(&self) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let (w, h) = (self.width as u32, self.height as u32);
        match self.carrier {
            Carrier::Bmp => {
                let mut header = b"BM".to_vec();
                words(&mut header, &[54 + w * h * 3, 0, 54]);
                bitmap_info(&mut header, w, h);
                (header, vec![], vec![])
            }
            Carrier::Avi => avi(w, h),
            // PNG wraps the rendered frame in a zlib stream after embedding.
            Carrier::Png => (vec![], vec![], vec![]),
            Carrier::Pdf => {
                let (header, trailer) = pdf(w, h);
                (header, vec![], trailer)
            }
            Carrier::Raw => unreachable!(),
        }
    }

    // The apparent motion and palette are independent of the encrypted file.
    // BMP and AVI rows are stored bottom-up and in BGR order.
    fn landscape(&self, out: &mut Vec<u8>, seed: [u8; 3], frame: usize) {
        let angle = std::f32::consts::TAU * frame as f32 / FRAMES as f32;
        let sun_x = 0.22 + f32::from(seed[1]) / 460.;
        let sun_y = 0.18 + f32::from(seed[2]) / 1000. + 0.035 * angle.cos();
        let ridges: Vec<_> = (0..self.width)
            .map(|x| {
                let u = x as f32 / self.width as f32;
                let ridge = |layer: f32| {
                    let t = (u + 0.03 * angle.sin() * (layer + 1.)) * (8. + layer * 2.)
                        + f32::from(seed[0]) / 40.
                        + layer * 5.;
                    0.54 + 0.15 * layer
                        + 0.08 * t.sin()
                        + 0.035 * (2.1 * t).cos()
                        + 0.012 * (7. * t).sin()
                };
                (ridge(0.), ridge(1.), ridge(2.), (u - sun_x).powi(2))
            })
            .collect();
        let rgb = matches!(self.carrier, Carrier::Pdf | Carrier::Png);
        for y in 0..self.height {
            let row = if rgb { y } else { self.height - 1 - y };
            let v = row as f32 / self.height as f32;
            let sky = [
                (72. + v * 270.) as u8,
                (111. + v * 135.) as u8,
                (190. - v * 85.) as u8,
            ];
            let dy2 = (v - sun_y).powi(2);
            for &(far, mid, near, dx2) in &ridges {
                let [r, g, b] = if v > near {
                    [20, 42, 68]
                } else if v > mid {
                    [44, 77, 99]
                } else if v > far {
                    [101, 111, 136]
                } else if dx2 + dy2 < 0.008 {
                    [248, 231, 183]
                } else {
                    sky
                };
                out.extend_from_slice(&if rgb { [r, g, b] } else { [b, g, r] });
            }
        }
    }

    fn embed(&self, payload: &[u8], dense: bool, rng: &mut impl Rng) -> Vec<u8> {
        // No cover to render when every bit of every RGB sample is used.
        if dense && self.carrier == Carrier::Png {
            return png::encode(self.width, self.height, payload);
        }
        let (mut out, frame_header, trailer) = self.container();
        out.reserve(
            self.pixel_bytes() + frame_header.len() * self.carrier.frames() + trailer.len(),
        );
        let seed: [u8; 3] = rng.gen();
        let frame_capacity = payload.len() / self.carrier.frames();
        for (index, data) in payload.chunks_exact(frame_capacity).enumerate() {
            out.extend_from_slice(&frame_header);
            if dense {
                out.extend_from_slice(data);
                continue;
            }
            let offset = out.len();
            self.landscape(&mut out, seed, index);
            // Exactly two channels per byte, high nibble first.
            for (pair, byte) in out[offset..].chunks_mut(2).zip(data) {
                pair[0] = (pair[0] & 0xf0) | (byte >> 4);
                pair[1] = (pair[1] & 0xf0) | (byte & 15);
            }
        }
        out.extend_from_slice(&trailer);
        if self.carrier == Carrier::Png {
            png::encode(self.width, self.height, &out)
        } else {
            out
        }
    }

    fn extract(
        &self,
        part: &[u8],
        output: &mut Vec<u8>,
        expected: usize,
        dense: bool,
    ) -> Result<()> {
        // Never use unchecked dimensions, offsets or lengths from storage.
        if self.carrier == Carrier::Png {
            let rows = png::decode(self.width, self.height, part)?;
            for row in rows.chunks_exact(3 * self.width + 1) {
                ensure!(row[0] == 0, "unsupported PNG row filter");
                extract_pixels(&row[1..], output, expected, dense);
            }
            return Ok(());
        }
        let (header, frame_header, trailer) = self.container();
        let stride = frame_header.len() + self.width * self.height * 3;
        ensure!(
            part.len() == header.len() + self.carrier.frames() * stride + trailer.len()
                && part.starts_with(&header)
                && part.ends_with(&trailer),
            "invalid carrier"
        );
        for frame in part[header.len()..part.len() - trailer.len()].chunks_exact(stride) {
            ensure!(frame.starts_with(&frame_header), "invalid frame header");
            extract_pixels(&frame[frame_header.len()..], output, expected, dense);
        }
        Ok(())
    }
}

fn extract_pixels(pixels: &[u8], output: &mut Vec<u8>, expected: usize, dense: bool) {
    let remaining = expected - output.len();
    if dense {
        output.extend_from_slice(&pixels[..pixels.len().min(remaining)]);
        return;
    }
    output.extend(
        pixels
            .chunks(2)
            .take(remaining)
            .map(|p| (p[0] << 4) | (p[1] & 15)),
    );
}

// Truecolor PNG with a single IDAT. Uncompressed DEFLATE makes the final
// image length independent of both the landscape and the ciphertext.
mod png {
    use anyhow::{ensure, Result};
    use crc::{Crc, CRC_32_ISO_HDLC};

    const CRC: Crc<u32> = Crc::<u32>::new(&CRC_32_ISO_HDLC);
    const BLOCK: usize = u16::MAX as usize;
    const IEND: &[u8] = b"\0\0\0\0IEND\xae\x42\x60\x82";
    const IDAT: usize = 8 + 25 + 4; // signature, IHDR, IDAT length
    const CONTAINER: usize = 8 + 25 + 12 + 12; // signature and 3 chunks
    pub(super) const OVERHEAD: usize = CONTAINER + 2 + 4; // zlib header and Adler-32

    pub(super) fn size(w: usize, h: usize) -> usize {
        let raw = h * (3 * w + 1);
        OVERHEAD + raw + 5 * raw.div_ceil(BLOCK)
    }

    fn header(w: usize, h: usize) -> Vec<u8> {
        let mut out = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        out.extend_from_slice(&(w as u32).to_be_bytes());
        out.extend_from_slice(&(h as u32).to_be_bytes());
        out.extend_from_slice(&[8, 2, 0, 0, 0]);
        out.extend_from_slice(&CRC.checksum(&out[12..]).to_be_bytes());
        out.extend_from_slice(&((size(w, h) - CONTAINER) as u32).to_be_bytes());
        out.extend_from_slice(b"IDAT\x78\x01");
        out
    }

    fn adler32(data: &[u8]) -> [u8; 4] {
        let (mut a, mut b) = (1u32, 0u32);
        // Reduce often enough that both 32-bit sums stay in range.
        for group in data.chunks(5552) {
            for &byte in group {
                a += u32::from(byte);
                b += a;
            }
            a %= 65521;
            b %= 65521;
        }
        ((b << 16) | a).to_be_bytes()
    }

    fn block_header(left: usize) -> [u8; 5] {
        let [lo, hi] = (left.min(BLOCK) as u16).to_le_bytes();
        [u8::from(left <= BLOCK), lo, hi, !lo, !hi]
    }

    pub(super) fn encode(w: usize, h: usize, pixels: &[u8]) -> Vec<u8> {
        let mut raw = Vec::with_capacity(h * (3 * w + 1));
        for row in pixels.chunks_exact(3 * w) {
            raw.push(0);
            raw.extend_from_slice(row);
        }
        let mut out = header(w, h);
        out.reserve(size(w, h) - out.len());
        for (i, block) in raw.chunks(BLOCK).enumerate() {
            out.extend_from_slice(&block_header(raw.len() - i * BLOCK));
            out.extend_from_slice(block);
        }
        out.extend_from_slice(&adler32(&raw));
        out.extend_from_slice(&CRC.checksum(&out[IDAT..]).to_be_bytes());
        out.extend_from_slice(IEND);
        out
    }

    pub(super) fn decode(w: usize, h: usize, part: &[u8]) -> Result<Vec<u8>> {
        let prefix = header(w, h);
        ensure!(
            part.len() == size(w, h) && part.starts_with(&prefix) && part.ends_with(IEND),
            "invalid PNG container"
        );
        let end = part.len() - IEND.len() - 4;
        ensure!(
            CRC.checksum(&part[IDAT..end]).to_be_bytes() == part[end..end + 4],
            "invalid PNG CRC"
        );
        // Decode exactly the computed block sequence, never inflate arbitrary
        // zlib input or use allocation sizes supplied by the stored image.
        let mut at = prefix.len();
        let length = h * (3 * w + 1);
        let mut raw = vec![0; length];
        for (i, block) in raw.chunks_mut(BLOCK).enumerate() {
            ensure!(
                part[at..at + 5] == block_header(length - i * BLOCK),
                "invalid PNG block"
            );
            at += 5;
            block.copy_from_slice(&part[at..at + block.len()]);
            at += block.len();
        }
        ensure!(adler32(&raw) == part[at..end], "invalid PNG Adler-32");
        Ok(raw)
    }
}

fn words(out: &mut Vec<u8>, values: &[u32]) {
    for value in values {
        out.extend_from_slice(&value.to_le_bytes());
    }
}

// BITMAPINFOHEADER: one plane, uncompressed 24-bit BGR.
fn bitmap_info(out: &mut Vec<u8>, w: u32, h: u32) {
    words(out, &[40, w, h, 1 | (24 << 16), 0, w * h * 3, 0, 0, 0, 0]);
}

fn avi(w: u32, h: u32) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    const FPS: u32 = 4;
    let n = FRAMES as u32;
    let size = w * h * 3;
    let movi = 4 + n * (size + 8);
    let mut header = b"RIFF".to_vec();
    // RIFF counts bytes after the size field. The movie list includes
    // its four-byte "movi" type, followed by the indexed DIB frames.
    let riff_size = 220 + movi + n * 16;
    words(&mut header, &[riff_size]);
    header.extend_from_slice(b"AVI LIST");
    words(&mut header, &[192]);
    header.extend_from_slice(b"hdrlavih");
    words(
        &mut header,
        &[
            56,
            1_000_000 / FPS,
            (size + 8) * FPS,
            0,
            0x10,
            n,
            0,
            1,
            size,
            w,
            h,
            0,
            0,
            0,
            0,
        ],
    );
    header.extend_from_slice(b"LIST");
    words(&mut header, &[116]);
    header.extend_from_slice(b"strlstrh");
    words(&mut header, &[56]);
    header.extend_from_slice(b"vidsDIB ");
    words(
        &mut header,
        &[0, 0, 0, 1, FPS, 0, n, size, u32::MAX, 0, 0, w | (h << 16)],
    );
    header.extend_from_slice(b"strf");
    words(&mut header, &[40]);
    bitmap_info(&mut header, w, h);
    header.extend_from_slice(b"LIST");
    words(&mut header, &[movi]);
    header.extend_from_slice(b"movi");
    let mut frame = b"00db".to_vec();
    words(&mut frame, &[size]);
    let mut index = b"idx1".to_vec();
    words(&mut index, &[16 * n]);
    for i in 0..n {
        index.extend_from_slice(b"00db");
        words(&mut index, &[0x10, 4 + i * (size + 8), size]);
    }
    (header, frame, index)
}

// The page paints one uncompressed RGB XObject. Every byte of its stream
// corresponds to an actual color channel, including on the final piece.
fn pdf(w: u32, h: u32) -> (Vec<u8>, Vec<u8>) {
    use std::fmt::Write;
    let drawing = "q 512 0 0 512 0 0 cm /Im Do Q\n";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 512 512] /Resources << /XObject << /Im 5 0 R >> >> /Contents 4 0 R >>".to_string(),
        format!("<< /Length {} >>\nstream\n{drawing}endstream", drawing.len()),
        format!("<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {}", w * h * 3),
    ];
    let mut head = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n".to_vec();
    let mut xref = String::from("xref\n0 6\n0000000000 65535 f \n");
    for (i, object) in objects.iter().enumerate() {
        writeln!(xref, "{:010} 00000 n ", head.len()).unwrap();
        head.extend_from_slice(format!("{} 0 obj\n{object}", i + 1).as_bytes());
        if i < 4 {
            head.extend_from_slice(b"\nendobj\n");
        }
    }
    // Align with whitespace inside the PDF syntax, keeping EOF final.
    let start = b" >>\nstream\n";
    head.resize(PDF_HEADER - start.len(), b' ');
    head.extend_from_slice(start);
    let end = "\nendstream\nendobj\n";
    let offset = head.len() + (w * h * 3) as usize + end.len();
    let mut tail = format!("{end}{xref}trailer\n<< /Size 6 /Root 1 0 R >>").into_bytes();
    let eof = format!("\nstartxref\n{offset}\n%%EOF\n");
    tail.resize(PDF_TRAILER - eof.len(), b' ');
    tail.extend_from_slice(eof.as_bytes());
    (head, tail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};

    const ALL: [Carrier; 5] = [
        Carrier::Raw,
        Carrier::Bmp,
        Carrier::Png,
        Carrier::Avi,
        Carrier::Pdf,
    ];

    #[test]
    fn wire_policy_and_bounds() {
        let json = serde_json::json!({
            "shape":false, "meanKiB":1024, "stdKiB":256, "carrier":"raw"
        });
        assert_eq!(serde_json::to_value(Policy::default()).unwrap(), json);
        assert_eq!(
            serde_json::from_value::<Policy>(json.clone()).unwrap(),
            Policy::default()
        );
        let mut dense = json.clone();
        dense["dense"] = true.into();
        assert!(serde_json::from_value::<Policy>(dense.clone())
            .unwrap()
            .validate()
            .is_err());
        dense["carrier"] = "png".into();
        let policy: Policy = serde_json::from_value(dense.clone()).unwrap();
        assert!(policy.dense);
        assert_eq!(serde_json::to_value(policy).unwrap(), dense);
        dense["dense"] = "true".into();
        assert!(serde_json::from_value::<Policy>(dense).is_err());
        let mut custom = json.clone();
        custom["shape"] = true.into();
        custom["minKiB"] = 768.into();
        custom["maxKiB"] = 1536.into();
        let policy: Policy = serde_json::from_value(custom.clone()).unwrap();
        policy.validate().unwrap();
        assert_eq!(serde_json::to_value(&policy).unwrap(), custom);
        for key in ["minKiB", "maxKiB"] {
            for value in [
                serde_json::Value::Null,
                "512".into(),
                (-1).into(),
                64.5.into(),
            ] {
                let mut bad = custom.clone();
                bad[key] = value;
                assert!(serde_json::from_value::<Policy>(bad).is_err());
            }
        }
        for (min_kib, max_kib) in [
            (63, 4096),
            (64, 4097),
            (768, 767),
            (1025, 2048),
            (256, 1023),
        ] {
            let invalid = Policy {
                min_kib,
                max_kib,
                ..policy.clone()
            };
            assert!(invalid.validate().is_err());
        }
        for (mean_kib, std_kib) in [(63, 0), (4097, 0), (512, 2049)] {
            let policy = Policy {
                mean_kib,
                std_kib,
                ..Default::default()
            };
            assert!(policy.encode(&[1]).is_err());
        }
        let mut invalid = json;
        invalid["carrier"] = "abc".into();
        assert!(serde_json::from_value::<Policy>(invalid).is_err());
    }

    #[test]
    fn narrow_sampling_is_not_clipped_and_single_size_is_deterministic() {
        let mut rng = StdRng::seed_from_u64(72);
        let mut policy = Policy {
            shape: true,
            min_kib: 512,
            max_kib: 513,
            mean_kib: 512,
            std_kib: 2048,
            ..Default::default()
        };
        for mean_kib in [512, 513] {
            policy.mean_kib = mean_kib;
            let mut quarters = [0; 4];
            for _ in 0..8192 {
                let n = policy.sample(&mut rng);
                assert!((512 * 1024..=513 * 1024).contains(&n));
                quarters[((n - 512 * 1024) / 256).min(3)] += 1;
            }
            assert!(quarters.iter().all(|n| (1800..2300).contains(n)));
        }
        policy.min_kib = 513;
        assert_eq!(policy.sample(&mut rng), 513 * 1024);
        assert_eq!(policy.encode(&[1]).unwrap()[0].len(), 513 * 1024);
    }

    #[test]
    fn media_bounds_account_for_complete_rows_and_headers() {
        for carrier in ALL {
            for min_kib in 64..=4096 {
                let policy = Policy {
                    shape: true,
                    min_kib,
                    mean_kib: min_kib,
                    carrier,
                    ..Default::default()
                };
                if carrier.object_size(MAX) < policy.min_bytes() {
                    assert!(policy.validate().is_err());
                    continue;
                }
                policy.validate().unwrap();
                let first = policy.minimum_budget();
                assert_eq!(carrier.object_size(first), first);
                assert!((policy.min_bytes()..=MAX).contains(&first));
                assert!(carrier.object_size(first - 1) < policy.min_bytes());
            }
        }
        // A 128 KiB PDF is an exact fit. A 128 KiB BMP cannot hold an
        // integral number of complete rows with its 54-byte header.
        let mut policy = Policy {
            shape: true,
            min_kib: 128,
            max_kib: 128,
            mean_kib: 128,
            carrier: Carrier::Pdf,
            ..Default::default()
        };
        assert_eq!(policy.encode(&[1]).unwrap()[0].len(), 128 * 1024);
        policy.carrier = Carrier::Bmp;
        assert!(policy.encode(&[1]).is_err());
        policy.shape = false;
        assert!(policy.encode(&[1]).unwrap()[0].len() < 128 * 1024);
    }

    #[test]
    fn actual_sizes_respect_custom_limits_for_every_piece() {
        let data: Vec<u8> = (0..=255).cycle().take(180_017).collect();
        for carrier in ALL {
            for (mean_kib, std_kib) in [(80, 0), (80, 2048), (92, 1)] {
                let policy = Policy {
                    shape: true,
                    min_kib: 80,
                    max_kib: 92,
                    mean_kib,
                    std_kib,
                    carrier,
                    ..Default::default()
                };
                let parts = policy.encode(&data).unwrap();
                assert!(parts.len() > 1);
                assert!(parts
                    .iter()
                    .all(|p| (80 * 1024..=92 * 1024).contains(&p.len())));
                assert_eq!(policy.decode(&parts, data.len()).unwrap(), data);
            }
        }
    }

    #[test]
    fn old_shaped_objects_below_the_default_lower_bound_remain_readable() {
        for carrier in [Carrier::Png, Carrier::Bmp, Carrier::Avi, Carrier::Pdf] {
            for dense in [true, false] {
                // The unshaped encoder still uses the original 64 KiB budget
                // for tiny files. These are the exact old fixed-size rasters.
                let policy = Policy {
                    carrier,
                    dense,
                    ..Default::default()
                };
                let parts = policy.encode(b"legacy").unwrap();
                assert!(parts[0].len() < MIN);
                for std_kib in [0, 256] {
                    let old = Policy {
                        shape: true,
                        mean_kib: 64,
                        std_kib,
                        ..policy.clone()
                    };
                    assert_eq!(old.decode(&parts, 6).unwrap(), b"legacy");
                }
            }
        }
    }

    #[test]
    fn normal_sampling_and_bounds() {
        let mut rng = StdRng::seed_from_u64(42);
        let policy = Policy::default();
        let samples: Vec<_> = (0..20_000)
            .map(|_| policy.sample(&mut rng) as f64 / 1024.)
            .collect();
        let mean = samples.iter().sum::<f64>() / samples.len() as f64;
        let variance =
            samples.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / samples.len() as f64;
        assert!((mean - 1024.).abs() < 8.);
        assert!((variance.sqrt() - 256.).abs() < 8.);
        for mean_kib in [64, 4096] {
            let policy = Policy {
                mean_kib,
                std_kib: 2048,
                ..Default::default()
            };
            for _ in 0..1000 {
                assert!((MIN..=MAX).contains(&policy.sample(&mut rng)));
            }
        }
    }

    #[test]
    fn slice_pad_and_reassemble() {
        let data: Vec<u8> = (0..=255).cycle().take(2 * MIN + 1).collect();
        for carrier in ALL {
            for (shape, std_kib) in [(false, 0), (true, 0), (true, 16)] {
                let policy = Policy {
                    carrier,
                    shape,
                    mean_kib: 64,
                    std_kib,
                    ..Default::default()
                };
                for bytes in [&data[..0], &data[..16], &data[..]] {
                    let parts = policy.encode(bytes).unwrap();
                    assert_eq!(policy.decode(&parts, bytes.len()).unwrap(), bytes);
                    if !shape && carrier == Carrier::Raw {
                        assert_eq!(parts, [bytes]);
                    } else if shape && std_kib == 0 {
                        assert!(parts.iter().all(|p| (MIN..=MIN + 1536).contains(&p.len())));
                        if bytes.len() > MIN {
                            assert!(parts.len() >= 3);
                            assert!(policy.decode(&parts[1..], bytes.len()).is_err());
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn dense_uses_every_sample_at_fixed_budget_and_slices_at_capacity() {
        for (carrier, start, size, capacity) in [
            (Carrier::Bmp, 54, 65718, 65664),
            (Carrier::Png, 49, 65889, 65664),
            (Carrier::Avi, 232, 66568, 66144),
            (Carrier::Pdf, 1024, 65648, 64368),
        ] {
            let policy = Policy {
                carrier,
                dense: true,
                shape: true,
                mean_kib: 64,
                std_kib: 0,
                ..Default::default()
            };
            let data: Vec<u8> = (0..=255).cycle().take(capacity + 1).collect();
            for n in [capacity, capacity + 1] {
                let parts = policy.encode(&data[..n]).unwrap();
                assert_eq!(parts.len(), n.div_ceil(capacity));
                assert!(parts.iter().all(|part| part.len() == size));
                assert_eq!(&parts[0][start..start + 256], &data[..256]);
                assert_eq!(policy.decode(&parts, n).unwrap(), &data[..n]);
            }
        }
    }

    #[test]
    fn dense_unshaped_and_random_targets_reassemble_without_extra_cover_space() {
        let data: Vec<u8> = (0..=255).cycle().take(300_017).collect();
        for carrier in [Carrier::Bmp, Carrier::Png, Carrier::Avi, Carrier::Pdf] {
            let mut policy = Policy {
                carrier,
                dense: true,
                shape: false,
                mean_kib: 96,
                std_kib: 16,
                ..Default::default()
            };
            let parts = policy.encode(&data).unwrap();
            assert_eq!(parts.len(), 1);
            assert!(parts[0].len() <= data.len() + 16384);
            assert_eq!(policy.decode(&parts, data.len()).unwrap(), data);
            policy.shape = true;
            let parts = policy.encode(&data).unwrap();
            assert_eq!(policy.decode(&parts, data.len()).unwrap(), data);
        }
    }

    #[test]
    fn png_geometry_can_be_recovered_from_actual_size() {
        for target in (MIN..=MAX).step_by(509).chain([MAX]) {
            let raster = Carrier::Png.raster(target);
            let actual = png::size(raster.width, raster.height);
            assert!(actual <= target && png::size(raster.width, raster.height + 1) > target);
            let decoded = Carrier::Png.raster(actual);
            assert_eq!(
                (raster.width, raster.height),
                (decoded.width, decoded.height)
            );
        }
    }

    #[test]
    fn png_spans_deflate_blocks_and_checks_integrity() {
        let policy = Policy {
            carrier: Carrier::Png,
            shape: true,
            mean_kib: 128,
            std_kib: 0,
            ..Default::default()
        };
        let data: Vec<u8> = (0..=255).cycle().take(60_000).collect();
        let parts = policy.encode(&data).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(policy.decode(&parts, data.len()).unwrap(), data);
        let end = parts[0].len() - 16;
        for offset in [16, 43, 49, 48 + 65535, end - 1] {
            let mut altered = parts.clone();
            altered[0][offset] ^= 1;
            assert!(policy.decode(&altered, data.len()).is_err());
            // A valid outer CRC cannot compensate for broken block headers
            // or a mismatched Adler-32 checksum inside the zlib stream.
            let crc = crc::Crc::<u32>::new(&crc::CRC_32_ISO_HDLC).checksum(&altered[0][37..end]);
            altered[0][end..end + 4].copy_from_slice(&crc.to_be_bytes());
            assert!(policy.decode(&altered, data.len()).is_err());
        }
    }

    #[test]
    fn carrier_lengths_cover_entire_objects() {
        let le = |b: &[u8]| u32::from_le_bytes(b[..4].try_into().unwrap()) as usize;
        // Same 64 KiB vectors as the Web and Android clients.
        for (carrier, start, size) in [
            (Carrier::Bmp, 54, 65286),
            (Carrier::Png, 49, 65451),
            (Carrier::Avi, 232, 65320),
            (Carrier::Pdf, 1024, 65216),
        ] {
            let policy = Policy {
                carrier,
                ..Default::default()
            };
            let mut parts = policy.encode(&[0xad, 0x01, 0xfe]).unwrap();
            let data = &parts[0];
            assert_eq!(data.len(), size);
            let nibbles: Vec<u8> = data[start..start + 6].iter().map(|n| n & 15).collect();
            assert_eq!(nibbles, [10, 13, 0, 1, 15, 14]);
            match carrier {
                Carrier::Bmp => {
                    assert!(data.starts_with(b"BM"));
                    assert_eq!(le(&data[2..]), data.len());
                    assert_eq!(le(&data[10..]) + le(&data[34..]), data.len());
                }
                Carrier::Png => {
                    assert!(data.starts_with(b"\x89PNG\r\n\x1a\n"));
                    assert!(data.ends_with(b"IEND\xae\x42\x60\x82"));
                }
                Carrier::Avi => {
                    assert!(data.starts_with(b"RIFF"));
                    assert_eq!(le(&data[4..]) + 8, data.len());
                    assert_eq!(le(&data[48..]), FRAMES);
                    let index = 220 + le(&data[216..]);
                    assert_eq!(&data[index..index + 4], b"idx1");
                    assert_eq!(index + 8 + le(&data[index + 4..]), data.len());
                }
                Carrier::Pdf => {
                    assert!(data.starts_with(b"%PDF-"));
                    assert!(data.ends_with(b"%%EOF\n"));
                    let tail = std::str::from_utf8(&data[data.len() - 24..]).unwrap();
                    let offset: usize = tail.lines().rev().nth(1).unwrap().parse().unwrap();
                    assert!(data[offset..].starts_with(b"xref\n"));
                }
                Carrier::Raw => unreachable!(),
            }
            parts[0][0] ^= 1;
            assert!(policy.decode(&parts, 3).is_err());
            parts[0][0] ^= 1;
            parts[0].push(0);
            assert!(policy.decode(&parts, 3).is_err());
        }
    }
}
