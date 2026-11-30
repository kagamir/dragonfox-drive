package dev.dragonfox.drive.gallery

import java.time.Instant
import java.time.ZoneOffset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PhotoCaptureTimeTest {
    @Test fun originalDateHonorsSourceOffsetAndSubsecondsOrUsesTheUploadingZone() {
        val date = "2026:11:29 12:02:36"
        val zone = ZoneOffset.ofHours(-6)
        assertEquals(Instant.parse("2026-11-29T04:02:36.234Z"), cameraInstant(date, "+08:00", "234500", zone))
        assertEquals(Instant.parse("2026-11-29T18:02:36.400Z"), cameraInstant(date, null, "4", zone))
        assertEquals(Instant.parse("2026-11-29T12:02:36Z"), cameraInstant(date, "Z", null, zone))
    }

    @Test fun missingOrInvalidOriginalMetadataCannotBecomeACaptureTime() {
        assertNull(cameraInstant(null, "+08:00", null))
        assertNull(cameraInstant("2026:02:29 13:22:00", "+08:00", null))
        assertNull(cameraInstant("2024:02:29 24:22:00", "+08:00", null))
        assertNull(cameraInstant("2026:11:29 12:02:36", "+08:99", null))
        assertNull(cameraInstant("0000:01:01 00:00:00", "Z", null))
    }
}
