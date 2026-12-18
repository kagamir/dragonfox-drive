package dev.dragonfox.drive.protocol

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.CRC32
import java.util.zip.InflaterInputStream
import javax.crypto.AEADBadTagException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DecorationTest {
    private val target = 65536

    @Test fun validatesPoliciesAndRejectsCoercions() {
        val policy = DecorationPolicy(shape = true, meanKiB = 128, stdKiB = 0, carrier = "pdf")
        assertEquals(policy, DecorationPolicy.fromJson(policy.toJson()))
        assertFalse(policy.toJson().has("dense"))
        assertFalse(policy.toJson().has("minKiB"))
        assertFalse(policy.toJson().has("maxKiB"))
        assertFalse(policy.toJson().has("flat"))
        val flat = DecorationPolicy(flat = true)
        assertTrue(flat.active)
        assertFalse(flat.decoratesBytes)
        assertEquals(flat, DecorationPolicy.fromJson(flat.toJson()))
        assertEquals(policy, DecorationPolicy.fromJson(policy.toJson().put("flat", false)))
        for (bounded in listOf(policy.copy(minKiB = 96), policy.copy(maxKiB = 160),
            policy.copy(minKiB = 96, maxKiB = 160, dense = true))) {
            assertTrue(bounded.customBounds)
            assertEquals(bounded, DecorationPolicy.fromJson(bounded.toJson()))
        }
        assertEquals(policy, DecorationPolicy.fromJson(policy.toJson().put("dense", false)))
        val dense = policy.copy(dense = true)
        assertEquals(dense, DecorationPolicy.fromJson(dense.toJson()))
        assertThrows(IllegalArgumentException::class.java) { dense.copy(carrier = "raw") }
        assertThrows(IllegalArgumentException::class.java) { Decoration.geometry("raw", target, dense = true) }
        assertFalse(DecorationPolicy().active)
        assertTrue(DecorationPolicy(carrier = "avi").active)
        assertEquals("image/png", Decoration.contentType("png"))
        assertEquals(".png", Decoration.extension("png"))
        for ((key, value) in listOf("carrier" to "exe", "meanKiB" to 63, "meanKiB" to 4097,
            "meanKiB" to "256", "stdKiB" to 0.1, "stdKiB" to 2049, "stdKiB" to -1, "shape" to 1,
            "dense" to "false", "dense" to 1, "dense" to org.json.JSONObject.NULL,
            "flat" to "true", "flat" to 0, "flat" to org.json.JSONObject.NULL,
            "minKiB" to 63, "minKiB" to 129, "minKiB" to "96", "minKiB" to 64.1,
            "maxKiB" to 4097, "maxKiB" to 127, "maxKiB" to "256", "maxKiB" to 2048.5,
            "minKiB" to org.json.JSONObject.NULL, "maxKiB" to org.json.JSONObject.NULL)) {
            assertThrows(IllegalArgumentException::class.java) {
                DecorationPolicy.fromJson(policy.toJson().put(key, value))
            }
        }
    }

    @Test fun targetsRespectTruncationAndZeroDeviation() {
        val policy = DecorationPolicy(shape = true, meanKiB = 256, stdKiB = 0)
        assertEquals(256 * 1024, policy.sampleTarget(16))
        assertEquals(256 * 1024, policy.sampleTarget(Int.MAX_VALUE))
        val unshaped = DecorationPolicy(carrier = "bmp")
        assertEquals(target, unshaped.sampleTarget(16))
        assertEquals(216384, unshaped.sampleTarget(100000))
        assertEquals(116384, unshaped.copy(dense = true).sampleTarget(100000))
        assertEquals(4 * 1024 * 1024, unshaped.sampleTarget(Int.MAX_VALUE))
        for (mean in listOf(64, 4096)) {
            val extreme = policy.copy(meanKiB = mean, stdKiB = 2048)
            repeat(500) { assertTrue(extreme.sampleTarget(1) in target..4194304) }
        }
    }

    @Test fun narrowAndFixedBoundsSampleQuicklyAtEitherEndpoint() {
        val fixed = DecorationPolicy(shape = true, minKiB = 96, meanKiB = 96, maxKiB = 96, stdKiB = 2048)
        assertEquals(96 * 1024, fixed.sampleTarget(1))
        for (mean in listOf(96, 97)) {
            val narrow = fixed.copy(maxKiB = 97, meanKiB = mean)
            val samples = List(512) { narrow.sampleTarget(17) }
            assertTrue(samples.all { it in (96 * 1024)..(97 * 1024) })
            assertTrue(samples.toSet().size > 100)
        }
        val wide = fixed.copy(minKiB = 80, maxKiB = 150, stdKiB = 24)
        repeat(512) { assertTrue(wide.sampleTarget(1) in (80 * 1024)..(150 * 1024)) }
        val off = fixed.copy(shape = false, carrier = "png")
        assertEquals(target, off.sampleTarget(1))
        assertTrue(off.sampleTarget(100_000) > 96 * 1024)
    }

    @Test fun shapedMediaRespectsBothPhysicalBoundsIncludingTheLastPaddedObject() {
        for ((carrier, firstSize) in mapOf("bmp" to 65718, "png" to 65889, "pdf" to 65648, "avi" to 66568)) {
            val fixed = DecorationPolicy(shape = true, meanKiB = 64, stdKiB = 0, carrier = carrier)
            assertEquals(firstSize, fixed.sampleTarget(1))
            assertTrue(Decoration.geometry(carrier, firstSize - 1).size < target)
            assertEquals(firstSize, Decoration.geometry(carrier, firstSize).size)
            for (dense in listOf(false, true)) {
                val policy = fixed.copy(minKiB = 96, meanKiB = 96, maxKiB = 100, stdKiB = 2048, dense = dense)
                repeat(128) {
                    val budget = policy.sampleTarget(1)
                    val size = Decoration.geometry(carrier, budget, dense).size
                    assertTrue(size in (96 * 1024)..(100 * 1024))
                }
                val encoded = Decoration.encodePart(carrier, policy.sampleTarget(1), byteArrayOf(42), dense)
                assertTrue(encoded.size in (96 * 1024)..(100 * 1024))
            }
        }
        // AVI needs another complete row in each frame, 8 bytes more than the upper limit.
        assertFalse(DecorationPolicy.fitsBounds("avi", 64, 65))
        assertThrows(IllegalArgumentException::class.java) {
            DecorationPolicy(shape = true, meanKiB = 64, maxKiB = 65, carrier = "avi")
        }
        assertThrows(IllegalArgumentException::class.java) {
            DecorationPolicy(shape = true, meanKiB = 64, maxKiB = 64, carrier = "png")
        }
    }

    @Test fun webLayoutUsesExactlyTheSameSizesAndCapacity() {
        // Size/usable ciphertext bytes for a 64 KiB budget and a non-round byte budget.
        fun checkLayout(carrier: String, budget: Int, size: Int, capacity: Int) {
            val g = Decoration.geometry(carrier, budget)
            assertEquals(size, g.size)
            assertEquals(capacity, g.capacity)
        }
        checkLayout("raw", target, 65536, 65536)
        checkLayout("bmp", target, 65286, 32616)
        checkLayout("png", target, 65451, 32616)
        checkLayout("pdf", target, 65216, 31968)
        checkLayout("avi", target, 65320, 32448)
        checkLayout("bmp", 2345678, 2344422, 1172184)
        checkLayout("png", 2345678, 2345495, 1172184)
        checkLayout("pdf", 2345678, 2345648, 1172184)
        checkLayout("avi", 2345678, 2344168, 1171872)
    }

    @Test fun fullAndShortPiecesUsePixelNibblesAndEndAtTheContainerBoundary() {
        for (kind in listOf("raw", "pdf", "bmp", "png", "avi")) {
            val g = Decoration.geometry(kind, target)
            for (size in listOf(16, g.capacity)) {
                val data = ByteArray(size) { (it * 177 + 89).toByte() }
                val bytes = Decoration.encodePart(kind, target, data)
                assertEquals(g.size, bytes.size)
                assertArrayEquals(data, Decoration.decodePart(kind, target, bytes, data.size))
                val view = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
                when (kind) {
                    "raw" -> assertArrayEquals(data, bytes.copyOf(size))
                    "bmp" -> assertEquals(54 + view.getInt(34), bytes.size)
                    "png" -> assertEquals("IEND", String(bytes, bytes.size - 8, 4, Charsets.US_ASCII))
                    "avi" -> assertEquals(bytes.size, view.getInt(4) + 8)
                    "pdf" -> assertEquals("%%EOF\n", String(bytes, bytes.size - 6, 6, Charsets.US_ASCII))
                }
                // Independently locate the first sample pair of each frame in file order.
                repeat(g.frames) { frame ->
                    val offset = when (kind) {
                        "avi" -> 232 + frame * (g.frameBytes + 8)
                        "bmp" -> 54
                        "png" -> 49
                        else -> 1024
                    }
                    val src = frame * g.frameBytes / 2
                    if (src < size) {
                        assertEquals((data[src].toInt() and 255) ushr 4, bytes[offset].toInt() and 15)
                        assertEquals(data[src].toInt() and 15, bytes[offset + 1].toInt() and 15)
                    }
                }
            }
        }
    }

    @Test fun densePiecesFillAllChannelsWithoutChangingTheContainerSize() {
        for (kind in listOf("pdf", "bmp", "png", "avi")) {
            val budget = 256 * 1024
            val legacy = Decoration.geometry(kind, budget)
            val g = Decoration.geometry(kind, budget, dense = true)
            assertEquals(legacy.size, g.size)
            assertEquals(2 * legacy.capacity, g.capacity)
            assertEquals(g.frameBytes * g.frames, g.capacity)
            for (size in listOf(17, g.capacity / 2 + 1, g.capacity)) {
                val data = ByteArray(size) { (it * 177 + 89).toByte() }
                val bytes = Decoration.encodePart(kind, budget, data, dense = true)
                assertEquals(g.size, bytes.size)
                assertArrayEquals(data, Decoration.decodePart(kind, budget, bytes, size, dense = true))
                if (size != g.capacity) continue
                val recovered = when (kind) {
                    "png" -> {
                        val idatLength = ByteBuffer.wrap(bytes).getInt(33)
                        val rows = InflaterInputStream(bytes.inputStream(41, idatLength)).use { it.readBytes() }
                        val stride = 3 * g.width
                        ByteArray(size).also {
                            repeat(g.height) { y ->
                                val row = y * (stride + 1)
                                assertEquals(0, rows[row].toInt())
                                rows.copyInto(it, y * stride, row + 1, row + 1 + stride)
                            }
                        }
                    }
                    "avi" -> ByteArray(size).also {
                        repeat(g.frames) { frame ->
                            val start = 232 + frame * (g.frameBytes + 8)
                            bytes.copyInto(it, frame * g.frameBytes, start, start + g.frameBytes)
                        }
                    }
                    "pdf" -> bytes.copyOfRange(1024, 1024 + size)
                    else -> bytes.copyOfRange(54, 54 + size)
                }
                assertArrayEquals(data, recovered)
            }
        }
    }

    @Test fun pngUsesOnlyRgbPixelsAcrossMultipleDeflateBlocks() {
        val budget = 1024 * 1024
        val g = Decoration.geometry("png", budget)
        val data = ByteArray(g.capacity) { (it * 177).toByte() }
        val bytes = Decoration.encodePart("png", budget, data)
        assertArrayEquals(data, Decoration.decodePart("png", budget, bytes, data.size))
        val idatLength = ByteBuffer.wrap(bytes).getInt(33)
        val rows = InflaterInputStream(bytes.inputStream(41, idatLength)).use { it.readBytes() }
        assertEquals((3 * g.width + 1) * g.height, rows.size)
        var at = 0
        var dest = 0
        val recovered = ByteArray(data.size)
        repeat(g.height) {
            assertEquals(0, rows[at++].toInt())
            repeat(3 * g.width / 2) {
                recovered[dest++] = ((rows[at++].toInt() shl 4) or (rows[at++].toInt() and 15)).toByte()
            }
        }
        assertArrayEquals(data, recovered)
    }

    @Test fun pngRejectsMalformedHeadersBlocksAndChecksums() {
        val bytes = Decoration.encodePart("png", target, byteArrayOf(1))
        for (index in listOf(0, 16, 29, 43, 44, 49, bytes.size - 20, bytes.size - 16, bytes.lastIndex)) {
            val altered = bytes.copyOf()
            altered[index] = (altered[index].toInt() xor 1).toByte()
            // A provider can recalculate the PNG CRC. Still validate the
            // DEFLATE block headers and the zlib checksum independently.
            if (index in 43 until bytes.size - 16) {
                val crc = CRC32().apply { update(altered, 37, bytes.size - 16 - 37) }
                ByteBuffer.wrap(altered).putInt(bytes.size - 16, crc.value.toInt())
            }
            assertThrows(IllegalArgumentException::class.java) { Decoration.decodePart("png", target, altered, 1) }
        }
    }

    @Test fun invalidBudgetsLengthsAndVideoHeadersFailClosed() {
        for (value in listOf(-1, 65535, 4194305, Int.MAX_VALUE)) {
            assertThrows(IllegalArgumentException::class.java) { Decoration.geometry("pdf", value) }
        }
        val g = Decoration.geometry("avi", target)
        val bytes = Decoration.encodePart("avi", target, byteArrayOf(1))
        assertThrows(IllegalArgumentException::class.java) { Decoration.encodePart("avi", target, ByteArray(0)) }
        assertThrows(IllegalArgumentException::class.java) { Decoration.decodePart("avi", target, bytes, g.capacity + 1) }
        assertThrows(IllegalArgumentException::class.java) { Decoration.decodePart("avi", target, bytes.copyOf(g.size - 1), 1) }
        bytes[224 + 7 * (8 + g.frameBytes)] = 0
        assertThrows(IllegalArgumentException::class.java) { Decoration.decodePart("avi", target, bytes, 1) }
    }

    @Test fun pixelTamperingStillFailsGcmAuthentication() {
        val key = ByteArray(32)
        val sealed = WireCrypto.seal(key, "test".toByteArray())
        val bytes = Decoration.encodePart("pdf", target, sealed.bytes)
        bytes[1024] = (bytes[1024].toInt() xor 1).toByte()
        val cipher = Decoration.decodePart("pdf", target, bytes, sealed.bytes.size)
        assertThrows(AEADBadTagException::class.java) { WireCrypto.open(key, cipher, sealed.iv) }
    }
}
