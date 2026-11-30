package dev.dragonfox.drive.ui

import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.CloudFolder
import java.text.Collator
import java.time.Instant
import java.time.format.DateTimeParseException

internal enum class HomeSort(val label: Int) {
    CAPTURE_NEWEST(R.string.df_sort_capture_newest),
    CAPTURE_OLDEST(R.string.df_sort_capture_oldest),
    NEWEST(R.string.df_sort_newest),
    OLDEST(R.string.df_sort_oldest),
    NAME_ASC(R.string.df_sort_name_asc),
    NAME_DESC(R.string.df_sort_name_desc);

    val byCapture get() = this == CAPTURE_NEWEST || this == CAPTURE_OLDEST

    fun orderFolders(items: List<CloudFolder>): List<CloudFolder> =
        order(items, CloudFolder::name, CloudFolder::id) { parseInstant(it.createdAt) }

    fun orderFiles(items: List<CloudFile>): List<CloudFile> =
        order(items, CloudFile::name, CloudFile::id) { file ->
            val capture = if (byCapture) parseInstant(file.capturedAt) else null
            capture ?: parseInstant(file.createdAt)
        }

    private fun <T> order(items: List<T>, name: (T) -> String, id: (T) -> String, date: (T) -> Instant?): List<T> {
        val collator = Collator.getInstance().apply { strength = Collator.SECONDARY }
        val byName = Comparator<T> { left, right -> collator.compare(name(left), name(right)) }
        if (this == NAME_ASC || this == NAME_DESC) {
            val directed = if (this == NAME_ASC) byName else byName.reversed()
            return items.sortedWith(directed.thenBy(id))
        }

        // Parse once per entry. ISO timestamps with different offsets and fractional
        // precision do not have the same chronological and lexicographic order.
        val dates = items.associate { id(it) to date(it) }
        val direction = if (this == NEWEST || this == CAPTURE_NEWEST) reverseOrder<Instant>() else naturalOrder()
        val byDate = compareBy<T, Instant?>(nullsLast(direction)) { dates[id(it)] }
        return items.sortedWith(byDate.then(byName).thenBy(id))
    }
}

private fun parseInstant(value: String?): Instant? =
    try { value?.let(Instant::parse) } catch (_: DateTimeParseException) { null }
