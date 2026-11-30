package dev.dragonfox.drive.protocol

import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeParseException

/** A filesystem without birth time can substitute mtime or epoch. Fall back to the source's modification time. */
internal fun filesystemCreatedAt(path: Path, providerModified: Instant? = null): Instant? = try {
    val attrs = Files.readAttributes(path, BasicFileAttributes::class.java)
    val modified = attrs.lastModifiedTime()
    val birth = attrs.creationTime()
    when {
        !attrs.isRegularFile -> null
        birth != modified && birth.toMillis() != 0L -> birth.toInstant()
        else -> providerModified ?: modified.takeIf { it.toMillis() != 0L }?.toInstant()
    }
} catch (_: IOException) {
    null
} catch (_: SecurityException) {
    null
} catch (_: UnsupportedOperationException) {
    null
}

/** Manifests use RFC 3339; SQLite's datetime('now') in older server rows is UTC. */
internal fun cloudTimestamp(value: String): String? = try {
    if (value.getOrNull(10) == ' ') {
        LocalDateTime.parse(value.replace(' ', 'T')).toInstant(ZoneOffset.UTC).toString()
    } else {
        Instant.parse(value).toString()
    }
} catch (_: DateTimeParseException) {
    null
}
