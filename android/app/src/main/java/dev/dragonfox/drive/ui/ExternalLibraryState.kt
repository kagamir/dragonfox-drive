package dev.dragonfox.drive.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.dragonfox.drive.R
import dev.dragonfox.drive.background.ActiveTransferService
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalFile
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.transfer.SafDocuments
import dev.dragonfox.drive.transfer.forEachBlock
import dev.dragonfox.drive.transfer.reopen
import dev.dragonfox.drive.transfer.transferUriGrants
import dev.dragonfox.drive.transfer.withScratchFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.nio.channels.Channels

/** Kept in the signed-in account's ViewModel so rotations cannot repeat an upload or save. */
internal class ExternalLibraryState(
    private val app: Context, private val scope: CoroutineScope, client: DriveClient, private val expired: () -> Unit,
) {
    private val api = ExternalLibraries(client)
    private val documents = SafDocuments(app.contentResolver)
    var libraries by mutableStateOf(emptyList<ExternalLibrary>())
        private set
    var selectedId by mutableStateOf<String?>(null)
        private set
    val selected get() = libraries.find { it.id == selectedId }
    var folderId by mutableStateOf<String?>(null)
        private set
    val folder get() = selected?.folders?.find { it.id == folderId }
    var files by mutableStateOf(emptyList<ExternalFile>())
        private set
    var draft by mutableStateOf<ExternalLibrary?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var conflictingEdit by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set
    var transferring by mutableStateOf(false)
        private set
    private var job: Job? = null

    fun edit(config: ExternalLibrary = ExternalLibrary(name = "", endpoint = "", protocol = "webdav", mode = "direct")) {
        error = null
        conflictingEdit = false
        draft = config
    }

    fun update(config: ExternalLibrary) { draft = config }
    fun report(message: String) { error = message }

    private fun run(grants: Intent? = null, operation: suspend () -> Unit) {
        if (busy) return
        busy = true
        transferring = grants != null
        error = null
        job = scope.launch {
            var lease: AutoCloseable? = null
            try {
                if (grants != null) {
                    val task = currentCoroutineContext().job
                    lease = ActiveTransferService.acquire(app, grants = grants, onStopped = { task.cancel() })
                }
                operation()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is StatusException && e.status == 401) expired()
                if (e is StatusException && e.status == 409 && draft != null) conflictingEdit = true
                error = e.localizedMessage ?: app.getString(R.string.df_request_failed)
            } finally {
                lease?.close()
                transferring = false
                busy = false
            }
        }
    }

    fun cancelTransfer() { if (transferring) job?.cancel() }

    private suspend fun reload() {
        val snapshot = withContext(Dispatchers.IO) { api.snapshot() }
        libraries = snapshot.keys.toList()
        files = selected?.let { snapshot.getValue(it) }.orEmpty()
        if (selected == null) selectedId = null
        if (folder == null) folderId = null
    }

    fun refresh() = run { reload() }
    fun enter() { if (draft == null) refresh() }

    fun reloadDraft() = run {
        val id = draft?.id
        reload()
        draft = libraries.firstOrNull { it.id == id }
        conflictingEdit = false
    }

    fun open(library: ExternalLibrary) {
        selectedId = library.id
        folderId = null
        files = emptyList()
        refresh()
    }

    fun enterFolder(id: String) {
        if (busy || selected?.folders?.any { it.id == id && it.parentId == folderId } != true) return
        error = null
        folderId = id
    }

    fun createFolder(library: ExternalLibrary, name: String) = run {
        val parent = folderId
        withContext(Dispatchers.IO) { api.createFolder(library, name, parent) }
        reload()
    }

    fun deleteFolder(library: ExternalLibrary, id: String) = run {
        withContext(Dispatchers.IO) { api.deleteFolder(library, id) }
        reload()
    }

    fun back(exit: () -> Unit) {
        if (busy) return
        error = null
        when {
            draft != null -> {
                draft = null
                refresh()
            }
            folderId != null -> folderId = folder?.parentId
            selectedId != null -> {
                selectedId = null
                files = emptyList()
                refresh()
            }
            else -> {
                libraries = emptyList()
                exit()
            }
        }
    }

    fun save(config: ExternalLibrary) = run {
        withContext(Dispatchers.IO) { api.save(config) }
        draft = null
        reload()
    }

    fun remove(library: ExternalLibrary) = run {
        withContext(Dispatchers.IO) { api.remove(library) }
        reload()
    }

    fun upload(library: ExternalLibrary, uris: List<Uri>) = run(grants = transferUriGrants(uris)) {
        // Keep the destination fixed even if another client deletes it between files.
        val parent = folderId
        for (uri in uris.distinct()) {
            withContext(Dispatchers.IO) {
                val task = currentCoroutineContext()
                val file = documents.file(uri)
                documents.input(uri).use { input ->
                    api.upload(library, file.name, file.mime, input, parent) { task.ensureActive() }
                }
            }
            // A later document in a batch may fail after earlier files have already been committed.
            reload()
        }
    }

    fun download(library: ExternalLibrary, file: ExternalFile, uri: Uri) = run(
        grants = transferUriGrants(listOf(uri), Intent.FLAG_GRANT_WRITE_URI_PERMISSION),
    ) {
        withContext(Dispatchers.IO) {
            val task = currentCoroutineContext()
            if (!documents.isEmpty(uri)) throw IOException(app.getString(R.string.transfer_choose_empty))
            var writing = false
            var destinationChanged = false
            try {
                // Authenticate the complete file before publishing any plaintext to the document provider.
                withScratchFile(app.cacheDir) { temp ->
                    api.download(library, file, Channels.newOutputStream(temp.channel)) { task.ensureActive() }
                    task.ensureActive()
                    destinationChanged = !documents.isEmpty(uri)
                    if (destinationChanged) throw IOException(app.getString(R.string.transfer_choose_empty))
                    documents.output(uri).use { output ->
                        writing = true
                        temp.reopen().forEachBlock({ task.ensureActive() }) { bytes, count -> output.write(bytes, 0, count) }
                    }
                }
            } catch (e: Exception) {
                if (!destinationChanged && (writing || runCatching { documents.isEmpty(uri) }.getOrDefault(false))) {
                    documents.discardOutput(uri)
                }
                throw e
            }
        }
    }

    fun delete(library: ExternalLibrary, file: ExternalFile) = run {
        try {
            withContext(Dispatchers.IO) { api.delete(library, file) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            // The deletion marker may already be committed; re-read it so retry is available.
            try { reload() } catch (refreshError: Exception) { if (refreshError is CancellationException) throw refreshError }
            throw e
        }
        reload()
    }
}
