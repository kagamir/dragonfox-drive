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

    private fun ids(sort: HomeSort) = sort.order(files, CloudFile::name, CloudFile::createdAt, CloudFile::id).map { it.id }

    @Test fun creationSortComparesInstantsAndKeepsUnknownDatesLastInBothDirections() {
        assertEquals(listOf("a", "b", "d", "e", "i", "u"), ids(HomeSort.NEWEST))
        assertEquals(listOf("b", "d", "e", "a", "i", "u"), ids(HomeSort.OLDEST))
    }

    @Test fun filenameSortHandlesBothDirectionsAndUsesStableIdsForIdenticalNames() {
        assertEquals(listOf("b", "d", "e", "i", "u", "a"), ids(HomeSort.NAME_ASC))
        assertEquals(listOf("a", "u", "i", "d", "e", "b"), ids(HomeSort.NAME_DESC))
    }
}
