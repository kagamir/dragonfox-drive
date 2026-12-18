package dev.dragonfox.drive.ui

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.ExternalStorageException
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.transfer.storageMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// The library name, folder tree and padding settings do not affect the storage request.
internal fun ExternalLibrary.sameConnection(other: ExternalLibrary?): Boolean {
    if (other == null || id != other.id || protocol != other.protocol || mode != other.mode ||
        endpoint != other.endpoint || (decoration?.carrier ?: "raw") != (other.decoration?.carrier ?: "raw") ||
        (decoration?.dense == true) != (other.decoration?.dense == true)) return false
    return if (protocol == "s3") bucket == other.bucket && prefix == other.prefix && region == other.region &&
        accessKey == other.accessKey && secretKey == other.secretKey
    else username == other.username && password == other.password
}

/** Kept in the signed-in account's ViewModel so rotations cannot repeat a save. */
internal class ExternalLibraryState(
    private val app: Context, private val scope: CoroutineScope, private val client: DriveClient, private val expired: () -> Unit,
) {
    private val api = ExternalLibraries(client)
    var libraries by mutableStateOf(emptyList<ExternalLibrary>())
        private set
    var localFolders by mutableStateOf(emptyList<CloudFolder>())
        private set
    var draft by mutableStateOf<ExternalLibrary?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var tested by mutableStateOf<ExternalLibrary?>(null)
        private set
    var testing by mutableStateOf(false)
        private set
    private var testFailed = false
    var conflictingEdit by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set

    fun edit(config: ExternalLibrary = ExternalLibrary(name = "", endpoint = "", protocol = "webdav", mode = "direct")) {
        error = null
        conflictingEdit = false
        tested = null
        testFailed = false
        draft = config
    }

    fun update(config: ExternalLibrary) {
        error = null
        if (!config.sameConnection(draft)) {
            tested = null
            testFailed = false
        }
        draft = config
    }

    private fun run(operation: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                operation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is StatusException && e.status == 401) expired()
                if (e is StatusException && e.status == 409 && draft != null) conflictingEdit = true
                error = when {
                    e is ExternalStorageException -> app.storageMessage(e)
                    e is StatusException && e.status == 409 -> app.getString(R.string.ext_catalog_conflict)
                    e is StatusException && e.status == 413 -> app.getString(R.string.ext_catalog_full)
                    e is javax.crypto.AEADBadTagException -> app.getString(R.string.ext_invalid_data_error)
                    else -> e.localizedMessage ?: app.getString(R.string.df_request_failed)
                }
            } finally {
                busy = false
            }
        }
    }

    private suspend fun reload() {
        var skipped = false
        val (available, folders) = withContext(Dispatchers.IO) {
            api.snapshot { skipped = true }.keys.toList() to client.listFolders()
        }
        libraries = available
        localFolders = folders
        if (skipped) error = app.getString(R.string.ext_mount_skipped)
    }

    fun refresh() = run { reload() }
    fun enter() { if (draft == null) refresh() }

    fun reloadDraft() = run {
        val id = draft?.id
        reload()
        tested = null
        testFailed = false
        draft = libraries.firstOrNull { it.id == id }
        conflictingEdit = false
    }

    fun back(exit: () -> Unit) {
        if (busy) return
        error = null
        if (draft != null) {
            tested = null
            draft = null
            refresh()
        } else {
            libraries = emptyList()
            localFolders = emptyList()
            exit()
        }
    }

    private suspend fun checkConnection(config: ExternalLibrary) {
        tested = null
        testing = true
        try {
            withContext(Dispatchers.IO) { api.testConnection(config) }
            tested = config
        } finally {
            testFailed = tested == null
            testing = false
        }
    }

    fun test(config: ExternalLibrary) = run { checkConnection(config) }

    fun save(config: ExternalLibrary) = run {
        val saved = libraries.find { it.id == config.id }
        if (testFailed || (!config.sameConnection(tested) && !config.sameConnection(saved))) checkConnection(config)
        withContext(Dispatchers.IO) { api.save(config) }
        tested = null
        draft = null
        reload()
    }

    fun remove(library: ExternalLibrary) = run {
        withContext(Dispatchers.IO) { api.remove(library) }
        reload()
    }
}
