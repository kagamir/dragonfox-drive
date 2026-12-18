package dev.dragonfox.drive.protocol

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.util.zip.Adler32
import java.util.zip.CRC32
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import org.json.JSONObject

private const val MIN_TARGET = 64 * 1024
private const val MAX_TARGET = 4096 * 1024
private val random = SecureRandom()

// A missing flag is the original nibble layout. Never coerce strings or null
// to a fallback mode, since that would change the capacity of every part.
internal fun JSONObject.readDense(): Boolean = if (has("dense")) requireNotNull(get("dense") as? Boolean) else false

data class DecorationPolicy(
    val shape: Boolean = false,
    val meanKiB: Int = 1024,
    val stdKiB: Int = 256,
    val carrier: String = "raw",
    val dense: Boolean = false,
    val minKiB: Int = 64,
    val maxKiB: Int = 4096,
    val flat: Boolean = false,
) {
    val minimumTarget: Int

    init {
        require(minKiB >= 64 && maxKiB <= 4096 && meanKiB in minKiB..maxKiB && stdKiB in 0..2048)
        require(carrier in setOf("raw", "bmp", "png", "avi", "pdf"))
        require(!dense || carrier != "raw")
        minimumTarget = if (shape) requireNotNull(minimumTarget(carrier, minKiB, maxKiB)) else MIN_TARGET
    }

    val decoratesBytes get() = shape || carrier != "raw"
    val active get() = flat || decoratesBytes
    val customBounds get() = minKiB != 64 || maxKiB != 4096

    fun sampleTarget(remaining: Int): Int {
        require(remaining > 0)
        if (!shape) {
            if (carrier == "raw") return remaining.coerceIn(MIN_TARGET, MAX_TARGET)
            val samples = remaining * if (dense) 1L else 2L
            return (samples + 16384).coerceIn(MIN_TARGET.toLong(), MAX_TARGET.toLong()).toInt()
        }
        return maxOf(minimumTarget, sampleBytes())
    }

    private fun sampleBytes(): Int {
        val mean = meanKiB * 1024
        val sigma = stdKiB * 1024
        if (sigma == 0 || minKiB == maxKiB) return mean
        val low = minKiB * 1024
        val high = maxKiB * 1024
        // A normal proposal is prohibitively slow in a narrow interval.
        // Uniform proposals there are accepted with probability at least exp(-2).
        if (high - low <= 2 * sigma) {
            while (true) {
                val target = low + random.nextInt(high - low + 1)
                val z = (target - mean).toDouble() / sigma
                if (random.nextDouble() < exp(-0.5 * z * z)) return target
            }
        }
        while (true) {
            val target = (mean + sigma * random.nextGaussian()).roundToInt()
            if (target in low..high) return target
        }
    }

    fun toJson(): JSONObject = JSONObject().put("shape", shape)
        .put("meanKiB", meanKiB).put("stdKiB", stdKiB).put("carrier", carrier)
        .apply {
            if (flat) put("flat", true)
            if (dense) put("dense", true)
            if (minKiB != 64) put("minKiB", minKiB)
            if (maxKiB != 4096) put("maxKiB", maxKiB)
        }

    companion object {
        fun fitsBounds(carrier: String, minKiB: Int, maxKiB: Int): Boolean =
            minKiB in 64..4096 && maxKiB in minKiB..4096 &&
                Decoration.geometry(carrier, maxKiB * 1024).size >= minKiB * 1024

        // Media can only grow by a complete scanline per frame. Find the
        // first target whose encoded object reaches the requested lower bound.
        fun minimumTarget(carrier: String, minKiB: Int, maxKiB: Int): Int? {
            if (!fitsBounds(carrier, minKiB, maxKiB)) return null
            val floor = minKiB * 1024
            if (carrier == "raw") return floor
            var low = floor
            var high = maxKiB * 1024
            while (low < high) {
                val mid = (low + high) / 2
                if (Decoration.geometry(carrier, mid).size < floor) low = mid + 1 else high = mid
            }
            return low
        }

        fun fromJson(obj: JSONObject): DecorationPolicy {
            // JSONObject.getInt coerces fractions, strings and even overflowing numbers.
            fun integer(key: String): Int {
                val n = obj.get(key)
                require(n is Number && n.toDouble() == n.toInt().toDouble())
                return n.toInt()
            }
            return DecorationPolicy(
                shape = requireNotNull(obj.get("shape") as? Boolean),
                meanKiB = integer("meanKiB"), stdKiB = integer("stdKiB"),
                carrier = obj.getString("carrier"),
                dense = obj.readDense(),
                minKiB = if (obj.has("minKiB")) integer("minKiB") else 64,
                maxKiB = if (obj.has("maxKiB")) integer("maxKiB") else 4096,
                flat = if (obj.has("flat")) requireNotNull(obj.get("flat") as? Boolean) else false,
            )
        }
    }
}

/** External layout shared with web/src/storage/decoration.ts. Only the caller's
 * authenticated catalog supplies target lengths. Never allocate from a media header. */
object Decoration {
    private const val VIDEO_FRAMES = 8
    private const val PDF_START = 1024
    private const val PDF_END = 256
    private const val AVI_START = 224

    fun extension(carrier: String) = when (carrier) {
        "raw" -> ""
        "bmp", "png", "avi", "pdf" -> ".$carrier"
        else -> throw IllegalArgumentException("Invalid carrier")
    }

    fun contentType(carrier: String) = when (carrier) {
        "raw" -> "application/octet-stream"
        "bmp" -> "image/bmp"
        "png" -> "image/png"
        "avi" -> "video/x-msvideo"
        "pdf" -> "application/pdf"
        else -> throw IllegalArgumentException("Invalid carrier")
    }

    data class Geometry(
        val size: Int, val capacity: Int, val width: Int, val height: Int, val frames: Int,
    ) {
        val frameBytes get() = width * height * 3
    }

    fun geometry(carrier: String, target: Int, dense: Boolean = false): Geometry {
        require(target in MIN_TARGET..MAX_TARGET)
        require(!dense || carrier != "raw")
        val samplesPerByte = if (dense) 1 else 2
        val overhead = when (carrier) {
            "raw" -> return Geometry(target, target, 0, 0, 0)
            "png" -> return Png.geometry(target, samplesPerByte)
            "bmp" -> 54
            "pdf" -> PDF_START + PDF_END
            "avi" -> AVI_START + VIDEO_FRAMES * 8 + 8 + VIDEO_FRAMES * 16
            else -> throw IllegalArgumentException("Invalid carrier")
        }
        val frames = if (carrier == "avi") VIDEO_FRAMES else 1
        val available = target - overhead
        // Four-pixel alignment keeps RGB rows contiguous in DIB frames.
        val width = 4 * (sqrt(available.toDouble() / (3 * frames)) / 4).toInt()
        val height = available / (width * 3 * frames)
        val pixels = width * height * 3 * frames
        return Geometry(overhead + pixels, pixels / samplesPerByte, width, height, frames)
    }

    fun encodePart(carrier: String, target: Int, data: ByteArray, dense: Boolean = false): ByteArray {
        val g = geometry(carrier, target, dense)
        require(data.size in 1..g.capacity)
        val padded = if (data.size == g.capacity) data else ByteArray(g.capacity).also {
            random.nextBytes(it)
            data.copyInto(it)
        }
        if (carrier == "raw") return padded
        val bytes = ByteArray(if (carrier == "png") g.frameBytes + g.height else g.size)
        val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        when (carrier) {
            "bmp" -> {
                buffer.text("BM").putInt(g.size).putInt(0).putInt(54)
                buffer.dib(g)
            }
            "pdf" -> buffer.pdf(g)
            "avi" -> buffer.avi(g)
        }

        val phase = if (dense) 0.0 else random.nextDouble() * PI * 2
        var src = 0
        repeat(g.frames) { frame ->
            val start = startOfPixels(carrier, g, frame)
            if (dense) {
                // All eight bits of each channel are payload. Leave frame headers intact.
                padded.copyInto(bytes, start, src, src + g.frameBytes)
                src += g.frameBytes
                return@repeat
            }
            paint(bytes, start, g, carrier == "pdf" || carrier == "png", phase + 2 * PI * frame / VIDEO_FRAMES)
            for (i in start until start + g.frameBytes step 2) {
                val value = padded[src++].toInt() and 255
                bytes[i] = ((bytes[i].toInt() and 0xf0) or (value ushr 4)).toByte()
                bytes[i + 1] = ((bytes[i + 1].toInt() and 0xf0) or (value and 15)).toByte()
            }
        }
        return if (carrier == "png") Png.encode(g, bytes) else bytes
    }

    private fun startOfPixels(carrier: String, g: Geometry, frame: Int) = when (carrier) {
        "png" -> 0 // PNG uses a separate scanline buffer.
        "bmp" -> 54
        "pdf" -> PDF_START
        "avi" -> AVI_START + frame * (8 + g.frameBytes) + 8
        else -> throw IllegalArgumentException("Invalid carrier")
    }

    fun decodePart(carrier: String, target: Int, bytes: ByteArray, length: Int, dense: Boolean = false): ByteArray {
        val g = geometry(carrier, target, dense)
        require(bytes.size == g.size && length in 1..g.capacity)
        val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        fun tag(at: Int, value: String) = value.indices.all { bytes[at + it].toInt() == value[it].code }
        when (carrier) {
            "raw" -> return bytes.copyOf(length)
            "bmp" -> require(tag(0, "BM") && buffer.getInt(2) == g.size && buffer.getInt(10) == 54)
            "pdf" -> require(tag(0, "%PDF-"))
            "avi" -> require(tag(0, "RIFF") && buffer.getInt(4) == g.size - 8 &&
                tag(8, "AVI ") && tag(220, "movi") && tag(g.size - 136, "idx1"))
        }
        val pixels = if (carrier == "png") Png.decode(g, bytes) else bytes
        val data = ByteArray(length)
        var dest = 0
        repeat(g.frames) { frame ->
            val start = startOfPixels(carrier, g, frame)
            if (carrier == "avi") require(tag(start - 8, "00db") && buffer.getInt(start - 4) == g.frameBytes)
            if (dense) {
                val n = minOf(g.frameBytes, length - dest)
                pixels.copyInto(data, dest, start, start + n)
                dest += n
                return@repeat
            }
            val end = start + minOf(g.frameBytes, 2 * (length - dest))
            for (i in start until end step 2) {
                data[dest++] = ((pixels[i].toInt() shl 4) or (pixels[i + 1].toInt() and 15)).toByte()
            }
        }
        return data
    }

    // Gradient sky with a moving sun and two layers of rolling hills. DIB stores
    // bottom-up BGR, whereas PNG and PDF image streams have top-down RGB scanlines.
    private fun paint(bytes: ByteArray, start: Int, g: Geometry, rgb: Boolean, phase: Double) {
        val w = g.width
        val h = g.height
        val sun = (w * (0.5 + 0.25 * sin(phase))).toInt()
        val radius = w / 10
        val ridge = IntArray(w) { x -> (h * (0.56 + 0.1 * sin(7.0 * x / w + phase))).toInt() }
        val hill = IntArray(w) { x -> (h * (0.74 + 0.1 * sin(5.0 * x / w - phase))).toInt() }
        for (y in 0 until h) {
            val sky = ((50 + 280 * y / h) shl 16) or ((73 + 150 * y / h) shl 8) or (150 - 18 * y / h)
            var i = start + (if (rgb) y else h - y - 1) * w * 3
            for (x in 0 until w) {
                val dx = x - sun
                val dy = y - h / 3
                val color = when {
                    y >= hill[x] -> 0x183448
                    y >= ridge[x] -> 0x456581
                    dx * dx + dy * dy <= radius * radius -> 0xffe9bb
                    else -> sky
                }
                bytes[i++] = (if (rgb) color ushr 16 else color).toByte()
                bytes[i++] = (color ushr 8).toByte()
                bytes[i++] = (if (rgb) color else color ushr 16).toByte()
            }
        }
    }

    private fun ByteBuffer.text(s: String): ByteBuffer = put(s.toByteArray(Charsets.ISO_8859_1))

    // One RGB8 IDAT using stored DEFLATE blocks. This keeps the final size
    // independent of the image content, including incompressible ciphertext.
    private object Png {
        private const val BLOCK = 65535
        private const val OVERHEAD = 63 // Signature, three chunks, zlib header and Adler-32.

        private fun size(w: Int, h: Int): Int {
            val n = h * (3 * w + 1)
            return OVERHEAD + n + 5 * ((n + BLOCK - 1) / BLOCK)
        }

        fun geometry(target: Int, samplesPerByte: Int): Geometry {
            var w = 4 * (sqrt((target - OVERHEAD) / 3.0) / 4).toInt()
            while (size(w, w) > target) w -= 4
            var h = (target - OVERHEAD) / (3 * w + 1)
            while (size(w, h) > target) h--
            return Geometry(size(w, h), 3 * w * h / samplesPerByte, w, h, 1)
        }

        private fun ByteArray.crc(start: Int, length: Int) =
            CRC32().also { it.update(this, start, length) }.value.toInt()

        private fun ByteArray.adler() = Adler32().also { it.update(this) }.value.toInt()

        private val end = ByteBuffer.allocate(12).apply {
            putInt(0).putInt(0x49454e44) // IEND
            putInt(array().crc(4, 4))
        }.array()

        private fun header(g: Geometry) = ByteBuffer.allocate(43).apply {
            putLong(0x89504e470d0a1a0auL.toLong())
            putInt(13).putInt(0x49484452).putInt(g.width).putInt(g.height) // IHDR
            putInt(0x08020000).put(0) // RGB, 8 bits/channel, no interlacing.
            putInt(array().crc(12, 17))
            putInt(g.size - 57).putInt(0x49444154).putShort(0x7801) // IDAT and zlib header.
        }.array()

        fun encode(g: Geometry, rows: ByteArray): ByteArray {
            // Make room for a zero filter byte at the start of each row in place.
            val stride = g.width * 3
            for (y in g.height - 1 downTo 0) {
                val at = y * (stride + 1)
                rows.copyInto(rows, at + 1, y * stride, (y + 1) * stride)
                rows[at] = 0
            }
            val output = ByteBuffer.allocate(g.size).put(header(g)).order(ByteOrder.LITTLE_ENDIAN)
            for (at in rows.indices step BLOCK) {
                val n = minOf(BLOCK, rows.size - at)
                output.put(if (at + n == rows.size) 1 else 0).putShort(n.toShort()).putShort(n.inv().toShort())
                output.put(rows, at, n)
            }
            output.order(ByteOrder.BIG_ENDIAN).putInt(rows.adler())
            output.putInt(output.array().crc(37, output.position() - 37)).put(end)
            check(output.position() == g.size)
            return output.array()
        }

        fun decode(g: Geometry, bytes: ByteArray): ByteArray {
            // Check exact lengths, type, dimensions and CRCs against the expected
            // geometry. Never pass provider-controlled bytes to an image inflater.
            val header = header(g)
            require(header.indices.all { bytes[it] == header[it] })
            require(end.indices.all { bytes[g.size - end.size + it] == end[it] })
            val input = ByteBuffer.wrap(bytes)
            require(input.getInt(g.size - 16) == bytes.crc(37, g.size - 16 - 37))
            input.position(header.size)
            input.order(ByteOrder.LITTLE_ENDIAN)
            val rows = ByteArray(g.frameBytes + g.height)
            for (at in rows.indices step BLOCK) {
                val n = minOf(BLOCK, rows.size - at)
                val last = at + n == rows.size
                require(input.get().toInt() == (if (last) 1 else 0))
                require(input.short == n.toShort() && input.short == n.inv().toShort())
                input.get(rows, at, n)
            }
            require(input.order(ByteOrder.BIG_ENDIAN).int == rows.adler())
            val stride = g.width * 3
            for (y in 0 until g.height) {
                val at = y * (stride + 1)
                require(rows[at].toInt() == 0)
                rows.copyInto(rows, y * stride, at + 1, at + 1 + stride)
            }
            return rows
        }
    }

    private fun ByteBuffer.dib(g: Geometry) {
        putInt(40).putInt(g.width).putInt(g.height).putShort(1).putShort(24)
        putInt(0).putInt(g.frameBytes).putInt(0).putInt(0).putInt(0).putInt(0)
    }

    private fun ByteBuffer.avi(g: Geometry) {
        val stride = 8 + g.frameBytes
        val fps = 4
        text("RIFF").putInt(g.size - 8).text("AVI LIST").putInt(192).text("hdrlavih").putInt(56)
        putInt(1_000_000 / fps).putInt(stride * fps).putInt(0).putInt(0x10).putInt(g.frames)
        putInt(0).putInt(1).putInt(g.frameBytes).putInt(g.width).putInt(g.height)
        repeat(4) { putInt(0) }
        text("LIST").putInt(116).text("strlstrh").putInt(56).text("vidsDIB ")
        putInt(0).putInt(0).putInt(0).putInt(1).putInt(fps).putInt(0).putInt(g.frames)
        putInt(g.frameBytes).putInt(-1).putInt(0).putInt(0).putShort(g.width.toShort()).putShort(g.height.toShort())
        text("strf").putInt(40)
        dib(g)
        text("LIST").putInt(4 + stride * g.frames).text("movi")
        check(position() == AVI_START)
        repeat(g.frames) {
            text("00db").putInt(g.frameBytes)
            position(position() + g.frameBytes)
        }
        text("idx1").putInt(16 * g.frames)
        repeat(g.frames) { text("00db").putInt(0x10).putInt(4 + stride * it).putInt(g.frameBytes) }
        check(position() == g.size)
    }

    private fun ByteBuffer.pdf(g: Geometry) {
        val offsets = mutableListOf<Int>()
        fun obj(body: String) {
            offsets.add(position())
            text("${offsets.size} 0 obj\n$body")
        }
        text("%PDF-1.4\n%âãÏÓ\n")
        obj("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
        obj("<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
        obj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${g.width} ${g.height}] " +
            "/Resources << /XObject << /Im 5 0 R >> >> /Contents 4 0 R >>\nendobj\n")
        val commands = "q ${g.width} 0 0 ${g.height} 0 0 cm /Im Do Q\n"
        obj("<< /Length ${commands.length} >>\nstream\n${commands}endstream\nendobj\n")
        obj("<< /Type /XObject /Subtype /Image /Width ${g.width} /Height ${g.height}\n" +
            "/ColorSpace /DeviceRGB /BitsPerComponent 8\n")
        val stream = "/Length ${g.frameBytes} >>\nstream\n"
        text("\n".repeat(PDF_START - position() - stream.length)).text(stream)
        position(PDF_START + g.frameBytes)
        text("\nendstream\nendobj\n")
        val xref = position()
        text("xref\n0 6\n0000000000 65535 f \n")
        for (offset in offsets) text("${offset.toString().padStart(10, '0')} 00000 n \n")
        val trailer = "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n$xref\n%%EOF\n"
        text("\n".repeat(g.size - position() - trailer.length)).text(trailer)
    }
}
