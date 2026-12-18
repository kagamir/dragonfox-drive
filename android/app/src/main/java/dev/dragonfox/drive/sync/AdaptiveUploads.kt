package dev.dragonfox.drive.sync

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

// Every publish advances a single encrypted catalog revision. Parallel writes to
// the same library would conflict even for unrelated files in different folders.
internal val SyncConfig.workerLimit: Int get() = if (remoteFolderId?.startsWith("mount:") == true) 1 else 3

internal suspend fun <T> uploadWithCapacity(
    pending: List<T>, capacity: StateFlow<Int>, workerLimit: Int = 3, upload: suspend (T) -> Unit,
) = coroutineScope {
    val next = AtomicInteger()
    val exhausted = MutableStateFlow(pending.isEmpty())
    repeat(minOf(workerLimit, pending.size)) { slot ->
        launch {
            while (!exhausted.value) {
                combine(capacity, exhausted) { limit, done -> done || slot < limit }.first { it }
                if (exhausted.value) break
                val i = next.getAndIncrement()
                if (i >= pending.lastIndex) exhausted.value = true
                if (i < pending.size) upload(pending[i])
            }
        }
    }
}
