package dev.dragonfox.drive.ui

import dev.dragonfox.drive.R
import java.text.Collator
import java.time.Instant
import java.time.format.DateTimeParseException

internal enum class HomeSort(val label: Int) {
    NEWEST(R.string.df_sort_newest),
    OLDEST(R.string.df_sort_oldest),
    NAME_ASC(R.string.df_sort_name_asc),
    NAME_DESC(R.string.df_sort_name_desc);

    fun <T> order(items: List<T>, name: (T) -> String, createdAt: (T) -> String?, id: (T) -> String): List<T> {
        val collator = Collator.getInstance().apply { strength = Collator.SECONDARY }
        val byName = Comparator<T> { left, right -> collator.compare(name(left), name(right)) }
        if (this == NAME_ASC || this == NAME_DESC) {
            val directed = if (this == NAME_ASC) byName else byName.reversed()
            return items.sortedWith(directed.thenBy(id))
        }

        // Parse once per entry. ISO timestamps with different offsets and fractional
        // precision do not have the same chronological and lexicographic order.
        val dates = items.associate { item ->
            val timestamp = createdAt(item)?.let {
                try { Instant.parse(it) } catch (_: DateTimeParseException) { null }
            }
            id(item) to timestamp
        }
        val direction = if (this == NEWEST) reverseOrder<Instant>() else naturalOrder()
        val byDate = compareBy<T, Instant?>(nullsLast(direction)) { dates[id(it)] }
        return items.sortedWith(byDate.then(byName).thenBy(id))
    }
}
