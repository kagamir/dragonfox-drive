package dev.dragonfox.drive.ui

import dev.dragonfox.drive.protocol.CloudFile
import org.junit.Assert.assertEquals
import org.junit.Test

class HomeSortTest {
    private fun file(id: String, name: String, date: String?) = CloudFile(id, null, name, 0, createdAt = date)

    private val files = listOf(
        file("d", "Beta", "2024-01-01T08:00:00+08:00"),
        file("e", "Beta", "2024-01-01T00:00:00Z"),
        file("a", "World", "2024-01-01T00:00:00.015Z"),
        file("u", "Unknown", null),
        file("b", "Alpha", "2024-01-01T00:00:00Z"),
        file("i", "Damaged", "unavailable"),
    )

    private fun ids(sort: HomeSort) = sort.orderFiles(files).map { it.id }

    @Test fun creationSortComparesInstantsAndKeepsUnknownDatesLastInBothDirections() {
        assertEquals(listOf("a", "b", "d", "e", "i", "u"), ids(HomeSort.NEWEST))
        assertEquals(listOf("b", "d", "e", "a", "i", "u"), ids(HomeSort.OLDEST))
    }

    @Test fun captureSortUsesExifEvenWhenBothFilenameAndCreationDateDisagree() {
        val recent = file("a", "IMG_19990101_000000.jpg", "2001-01-01T00:00:00Z")
            .copy(capturedAt = "2026-11-29T12:02:36+08:00")
        val older = file("b", "IMG_20990101_000000.jpg", "2030-01-01T00:00:00Z")
            .copy(capturedAt = "2026-11-28T12:12:19+08:00")
        val renamed = recent.copy(id = "c", name = "Renamed without extension", capturedAt = "2026-11-29T04:02:36.001Z")
        val rows = listOf(older, recent, renamed)
        assertEquals(listOf(renamed, recent, older), HomeSort.CAPTURE_NEWEST.orderFiles(rows))
        assertEquals(listOf(older, recent, renamed), HomeSort.CAPTURE_OLDEST.orderFiles(rows))
        assertEquals(listOf(older, recent, renamed), HomeSort.NEWEST.orderFiles(rows))
    }

    @Test fun absentOrInvalidExifFallsBackToCreationAndNeverInfersTimeFromTheName() {
        val first = file("a", "IMG_19990101_000000.jpg", "2025-11-29T00:00:00Z")
        val second = file("b", "IMG_20990101_000000.jpg", "2025-11-28T00:00:00Z").copy(capturedAt = "invalid")
        val undated = file("c", "VID_20991231_235959.mp4", null)
        val rows = listOf(second, undated, first)
        assertEquals(listOf(first, second, undated), HomeSort.CAPTURE_NEWEST.orderFiles(rows))
        assertEquals(listOf(second, first, undated), HomeSort.CAPTURE_OLDEST.orderFiles(rows))
    }

    @Test fun filenameSortHandlesBothDirectionsAndUsesStableIdsForIdenticalNames() {
        assertEquals(listOf("b", "d", "e", "i", "u", "a"), ids(HomeSort.NAME_ASC))
        assertEquals(listOf("a", "u", "i", "d", "e", "b"), ids(HomeSort.NAME_DESC))
    }
}
