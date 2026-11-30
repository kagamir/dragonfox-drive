package dev.dragonfox.drive.gallery

import androidx.exifinterface.media.ExifInterface
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.ResolverStyle
import java.util.Locale

private val cameraDate = DateTimeFormatter.ofPattern("uuuu:MM:dd HH:mm:ss", Locale.ROOT)
    .withResolverStyle(ResolverStyle.STRICT)
private val cameraOffset = Regex("Z|[+-][0-9]{2}:[0-9]{2}")

internal fun cameraInstant(original: String?, offset: String?, fraction: String?, zone: ZoneId = ZoneId.systemDefault()): Instant? {
    val date = original?.trim() ?: return null
    if (date.length != 19 || date.startsWith("0000")) return null
    return try {
        val time = LocalDateTime.parse(date, cameraDate)
        val digits = fraction.orEmpty().trim()
        val millis = if (digits.isNotEmpty() && digits.all { it in '0'..'9' }) digits.take(3).padEnd(3, '0').toInt() else 0
        val local = time.withNano(millis * 1_000_000)
        val sourceOffset = offset.orEmpty().trim()
        when {
            sourceOffset.isEmpty() -> local.atZone(zone).toInstant()
            cameraOffset.matches(sourceOffset) -> local.toInstant(ZoneOffset.of(sourceOffset))
            else -> null
        }
    } catch (_: DateTimeException) {
        null
    }
}

/** Only inspect bytes already read for the first encrypted upload chunk. */
internal fun photoCaptureTime(firstChunk: ByteArray): String? {
    // Even a minimal EXIF record containing DateTimeOriginal needs a TIFF header and a 20-byte tag value.
    if (firstChunk.size < 28) return null
    val head = String(firstChunk, 0, 12, Charsets.ISO_8859_1)
    val exifContainer = head.startsWith("\u00ff\u00d8\u00ff") || head.startsWith("\u0089PNG") ||
        head.startsWith("II") || head.startsWith("MM") || head.startsWith("FUJIFILMCCD") ||
        (head.startsWith("RIFF") && head.startsWith("WEBP", 8)) || head.startsWith("ftyp", 4)
    if (!exifContainer) return null
    return parseExif {
        val exif = ExifInterface(firstChunk.inputStream())
        cameraInstant(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL),
            exif.getAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL),
            exif.getAttribute(ExifInterface.TAG_SUBSEC_TIME_ORIGINAL))?.toString()
    }
}
