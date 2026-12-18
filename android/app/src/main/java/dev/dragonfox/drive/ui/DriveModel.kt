package dev.dragonfox.drive.ui

import android.app.Application
import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.dragonfox.drive.background.AccountTransfers
import dev.dragonfox.drive.background.ActiveTransferService
import dev.dragonfox.drive.background.TransferRuntime
import dev.dragonfox.drive.R
import dev.dragonfox.drive.gallery.PhotoLoader
import dev.dragonfox.drive.mounts.MountedLibrary
import dev.dragonfox.drive.mounts.mountPath
import dev.dragonfox.drive.mounts.mounts
import dev.dragonfox.drive.mounts.resolve
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.protocol.ExternalStorageException
import dev.dragonfox.drive.protocol.HOME_TEXT_LIMIT
import dev.dragonfox.drive.protocol.HomeTextDocument
import dev.dragonfox.drive.protocol.openHomeText
import dev.dragonfox.drive.protocol.saveHomeText
import java.nio.ByteBuffer
import dev.dragonfox.drive.protocol.DecorationPolicy
import dev.dragonfox.drive.protocol.CloudFile
import dev.dragonfox.drive.protocol.FolderType
import dev.dragonfox.drive.protocol.CloudFolder
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.sync.SyncEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import dev.dragonfox.drive.transfer.ManualTransfers
import dev.dragonfox.drive.transfer.MoveConflict
import dev.dragonfox.drive.transfer.moveAcrossLibraries
import dev.dragonfox.drive.transfer.storageMessage
import kotlinx.coroutines.async
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

internal class DriveModel(private val app: Application) : AndroidViewModel(app), HomeManagement {
    private val preferences = app.getSharedPreferences("appearance", Context.MODE_PRIVATE)
    var theme by mutableStateOf(ThemeChoice.entries.find { it.name == preferences.getString("theme", null) } ?: ThemeChoice.SYSTEM)
        private set

    fun selectTheme(choice: ThemeChoice) {
        preferences.edit().putString("theme", choice.name).apply()
        theme = choice
    }

    private val runtime = TransferRuntime.get(app)
    @Volatile private var client: DriveClient? = null
    private var homeScope: CoroutineScope? = null
    private val cloudChanges = Mutex()
    val homeTextDraft = HomeTextDraft()
    val homeShareDraft = HomeShareDraft()
    override val submissions = HomeSubmissions(viewModelScope)
    override var newTextBody by mutableStateOf("")
    var externalLibraries by mutableStateOf<ExternalLibraryState?>(null)
        private set
    var manualTransfers by mutableStateOf<ManualTransfers?>(null)
        private set
    var homeRefreshNotice by mutableStateOf<String?>(null)
        private set
    fun dismissHomeNotice() { homeRefreshNotice = null }
    var engine by mutableStateOf<SyncEngine?>(null)
        private set
    var account by mutableStateOf<DriveSession?>(null)
        private set
    var lastLogin: LoginHint? = null
        private set
    var restoring by mutableStateOf(true)
        private set
    var busy by mutableStateOf(false)
        private set
    var authError by mutableStateOf<String?>(null)
        private set
    var photoLoader by mutableStateOf<PhotoLoader?>(null)
        private set
    // Home and Sync project mounts onto the same local folder tree.
    var mounts by mutableStateOf(emptyList<MountedLibrary>())
        private set
    var cloudFiles by mutableStateOf<List<CloudFile>>(emptyList())
        private set
    var cloudFolders by mutableStateOf<List<CloudFolder>>(emptyList())
        private set

    init {
        viewModelScope.launch {
            try {
                runtime.restore(forUi = true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                authError = app.getString(R.string.df_unlock_failed)
            }
            runtime.current.collect { active ->
                if (active == null) {
                    lastLogin = withContext(Dispatchers.IO) {
                        runCatching { SessionVault(app).lastLogin() }.getOrNull()
                    }
                }
                bindAccount(active)
                restoring = false
            }
        }
    }

    private fun bindAccount(active: AccountTransfers?) {
        if (active?.client !== client) {
            clearHome()
            client = active?.client
            engine = active?.engine
            manualTransfers = active?.manual
            account = active?.client?.session
            if (active != null) {
                val scope = CoroutineScope(viewModelScope.coroutineContext + SupervisorJob(viewModelScope.coroutineContext.job))
                homeScope = scope
                externalLibraries = ExternalLibraryState(app, scope, active.client, connectionChanged = { library ->
                    if (runtime.current.value !== active) throw CancellationException()
                    active.engine.mountChanged(library.id, library.disconnected)
                    if (library.disconnected) active.manual.cancelMount(library.id)
                    // Do not let an older in-flight Home refresh restore a disconnected mount.
                    cloudChanges.withLock {
                        if (library.disconnected) {
                            mounts = mounts.filterNot { it.config.id == library.id }
                            photoLoader?.clear()
                        } else reloadMounts(active.client)
                    }
                }) {
                    if (client === active.client) signOut(expired = true)
                }
                val provider = ExternalLibraries(active.client)
                photoLoader = PhotoLoader(app) { file, checkActive, consume ->
                    val path = file.id.mountPath()
                    if (path == null) active.client.readFile(file, checkActive, consume)
                    else {
                        val mount = mounts.resolve(path)
                        provider.readFile(mount.config, mount.file(file.id), checkActive, consume)
                    }
                }
                scope.launch {
                    active.cloudChanges.drop(1).collect {
                        try { refreshDrive() }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) {
                            if (client === active.client) homeRefreshNotice = app.getString(R.string.df_home_refresh_failed)
                        }
                    }
                }
            }
        }
        if (active == null && runtime.expired) authError = app.getString(R.string.df_expired)
    }

    fun clearAuthError() { authError = null }

    fun authenticate(server: String, user: String, password: String, register: Boolean) {
        if (busy) return
        busy = true
        authError = null
        viewModelScope.launch {
            try {
                runtime.authenticate(server.trim(), user.trim(), password, register)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                authError = when ((e as? StatusException)?.status) {
                    401 -> app.getString(R.string.df_bad_credentials)
                    403 -> app.getString(R.string.df_forbidden)
                    else -> e.localizedMessage ?: app.getString(R.string.df_request_failed)
                }
            } finally { busy = false }
        }
    }

    private fun currentApi(): DriveClient = client ?: throw CancellationException()

    private suspend fun <T> onServer(api: DriveClient, request: (DriveClient) -> T): T {
        if (runtime.current.value?.client !== api) throw CancellationException()
        try {
            val result = withContext(Dispatchers.IO) { request(api) }
            if (runtime.current.value?.client !== api) throw CancellationException()
            return result
        } catch (e: ExternalStorageException) {
            throw java.io.IOException(app.storageMessage(e), e)
        } catch (e: StatusException) {
            if (client === api && e.status == 401) signOut(expired = true)
            throw e
        }
    }

    suspend fun storageDecoration(policy: DecorationPolicy? = null) =
        onServer(currentApi()) { it.storageDecoration(policy) }

    suspend fun <T> homeRead(request: (DriveClient) -> T): T = onServer(currentApi(), request)

    private suspend fun reload(api: DriveClient) {
        val (folders, files) = onServer(api) { it.listFolders() to it.listFiles() }
        cloudFolders = folders
        cloudFiles = files
        homeRefreshNotice = null
        reloadMounts(api)
    }

    private suspend fun reloadMounts(api: DriveClient) {
        try {
            var skipped = false
            mounts = onServer(api) { ExternalLibraries(it).mounts { skipped = true } }
            if (skipped) homeRefreshNotice = app.getString(R.string.ext_mount_skipped)
        } catch (e: Exception) {
            // A provider index error must not block access to local folders.
            if (e is CancellationException || (e is StatusException && e.status == 401)) throw e
            mounts = emptyList()
            homeRefreshNotice = app.getString(R.string.ext_mount_reload_error)
        }
    }

    suspend fun refreshFolders() {
        val api = currentApi()
        cloudChanges.withLock {
            cloudFolders = onServer(api, DriveClient::listFolders)
            reloadMounts(api)
        }
    }

    suspend fun refreshDrive() {
        val api = currentApi()
        cloudChanges.withLock { reload(api) }
    }

    // Once submitted, finish and refresh even when the user rotates or leaves Home.
    // A failed refresh must not turn an already committed create into a retry.
    suspend fun <T> homeWrite(request: (DriveClient) -> T): T {
        val api = currentApi()
        val scope = homeScope ?: throw CancellationException()
        return scope.async {
            cloudChanges.withLock {
                try {
                    onServer(api, request)
                } finally {
                    if (client === api) {
                        try { reload(api) }
                        catch (e: CancellationException) { throw e }
                        catch (e: Exception) {
                            if (client === api) homeRefreshNotice = app.getString(R.string.df_home_refresh_failed)
                        }
                    }
                }
            }
        }.await()
    }

    suspend fun setFolderType(id: String, type: FolderType) {
        val path = id.mountPath()
        homeWrite { client ->
            if (path == null) client.setFolderType(id, type)
            else ExternalLibraries(client).setFolderType(mounts.resolve(path).config, path.itemId, type)
        }
    }

    override suspend fun createFolder(parentId: String?, name: String) {
        val path = parentId.mountPath()
        homeWrite { client ->
            if (path == null) client.createFolder(parentId, name)
            else ExternalLibraries(client).createFolder(mounts.resolve(path).config, name, path.itemId)
        }
    }

    override suspend fun createText(parentId: String?, name: String, content: String) {
        val path = parentId.mountPath()
        homeWrite { client ->
            if (path == null) client.createTextFile(parentId, name, content)
            else ExternalLibraries(client).upload(mounts.resolve(path).config, name, "text/plain",
                content.byteInputStream(), path.itemId)
        }
    }

    suspend fun readText(file: CloudFile, latest: Boolean = false): HomeTextDocument = homeRead { client ->
        val path = file.id.mountPath()
        if (path == null) {
            val current = if (!latest) file else {
                client.listFolders()
                client.listFiles().first { it.id == file.id }
            }
            check(canEditHomeFile(current))
            client.openHomeText(current)
        } else {
            val provider = ExternalLibraries(client)
            val mount = (if (latest) provider.mounts() else mounts).resolve(path)
            check(canEditHomeFile(file))
            var text: String? = null
            provider.readFile(mount.config, mount.file(file.id), {}) { bytes ->
                require(bytes.size.toLong() == file.size && bytes.size <= HOME_TEXT_LIMIT)
                text = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
                false
            }
            HomeTextDocument(file, mount.config.revision.toString(), checkNotNull(text))
        }
    }

    suspend fun saveText(document: HomeTextDocument, text: String) {
        val path = document.file.id.mountPath()
        homeWrite { client ->
            if (path == null) client.saveHomeText(document, text)
            else {
                val provider = ExternalLibraries(client)
                val mount = provider.mounts().resolve(path)
                if (mount.config.revision.toString() != document.updatedAt)
                    throw StatusException(409, app.getString(R.string.ext_catalog_conflict))
                provider.replaceText(mount.config, mount.file(document.file.id), text)
            }
        }
    }

    override suspend fun rename(item: HomeItem, name: String) {
        val path = item.id.mountPath()
        homeWrite { client ->
            if (path == null) {
                if (item.isFolder) client.renameFolder(item.id, name) else client.renameFile(item.id, name)
            } else {
                val provider = ExternalLibraries(client)
                val config = mounts.resolve(path).config
                if (path.itemId == null) provider.save(config.copy(name = name))
                else provider.rename(config, path.itemId, name)
            }
        }
    }

    override suspend fun move(items: List<HomeItem>, parentId: String?) {
        val first = items.first().id.mountPath()
        val destination = parentId.mountPath()
        require(items.all { it.id.mountPath()?.libraryId == first?.libraryId })
        if (first != null && first.itemId == null) {
            require(items.size == 1 && destination == null)
            homeWrite { ExternalLibraries(it).save(mounts.resolve(first).config.copy(mountParentId = parentId)) }
            return
        }
        if (first?.libraryId != destination?.libraryId) {
            moveAcross(items, parentId)
            return
        }
        if (first == null) {
            applyBatch(items) { api, item ->
                if (item.isFolder) api.moveFolder(item.id, parentId) else api.moveFile(item.id, parentId)
            }
            return
        }
        homeWrite { client ->
            val ids = items.map { requireNotNull(first.destination(it.id)) }
            ExternalLibraries(client).move(mounts.resolve(first).config, ids, first.destination(parentId))
        }
    }

    private suspend fun moveAcross(items: List<HomeItem>, parentId: String?) {
        val scope = homeScope ?: throw CancellationException()
        val stopped = AtomicBoolean()
        try {
            homeWrite { api ->
                ActiveTransferService.acquire(app, onStopped = { stopped.set(true) }).use {
                    moveAcrossLibraries(api, items.map { it.id }, parentId, cloudFolders, cloudFiles, mounts) {
                        if (!scope.isActive || runtime.current.value?.client !== api) throw CancellationException()
                        if (stopped.get()) throw IOException(app.getString(R.string.df_request_failed))
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: MoveConflict) {
            throw IOException(app.getString(if (e.containsMount) R.string.df_move_contains_mount else R.string.df_move_duplicate), e)
        } catch (e: Exception) {
            val reason = if (e is StatusException && e.status == 409) app.getString(R.string.ext_catalog_conflict)
                else e.localizedMessage ?: app.getString(R.string.df_request_failed)
            throw IOException(app.getString(R.string.df_move_incomplete, reason), e)
        }
    }

    override suspend fun delete(items: List<HomeItem>) {
        val path = items.first().id.mountPath()
        if (path == null) {
            require(items.none { it.id.mountPath() != null })
            applyBatch(items) { api, item ->
                if (item.isFolder) api.deleteFolder(item.id) else api.deleteFile(item.id)
            }
        } else {
            // A mount root is a connection. Never delete it or mix catalogs in a batch.
            val ids = items.map { requireNotNull(path.destination(it.id)) }
            val library = mounts.resolve(path).config
            homeWrite { ExternalLibraries(it).deleteSelected(library, ids) }
        }
    }

    private suspend fun applyBatch(items: List<HomeItem>, action: (DriveClient, HomeItem) -> Unit) {
        // Home selections contain siblings. Each selected subtree is one server operation.
        homeWrite { api ->
            val failures = linkedMapOf<HomeItem, String>()
            val selection = items.distinctBy(HomeItem::key)
            for (item in selection) {
                if (runtime.current.value?.client !== api) throw CancellationException()
                try { action(api, item) }
                catch (e: CancellationException) { throw e }
                catch (e: Exception) {
                    if (e is StatusException && e.status == 401) throw e
                    failures[item] = e.localizedMessage ?: app.getString(R.string.df_request_failed)
                }
            }
            if (failures.isNotEmpty()) {
                val first = failures.entries.first()
                throw HomeBatchException(failures.keys, app.getString(R.string.df_home_batch_failed,
                    selection.size - failures.size, selection.size, first.key.name, first.value))
            }
        }
    }

    fun setVisible(value: Boolean) = runtime.setVisible(this, value)

    fun signOut(expired: Boolean = false) {
        client?.let { runtime.signOut(it, expired) }
    }

    private fun clearHome() {
        submissions.clear()
        homeTextDraft.clear()
        homeShareDraft.clear()
        newTextBody = ""
        homeRefreshNotice = null
        homeScope?.cancel()
        homeScope = null
        externalLibraries = null
        photoLoader?.clear()
        photoLoader = null
        mounts = emptyList()
        cloudFiles = emptyList()
        cloudFolders = emptyList()
    }

    override fun onCleared() {
        runtime.setVisible(this, false)
        clearHome()
        super.onCleared()
    }
}

internal class HomeBatchException(val remaining: Set<HomeItem>, message: String) : Exception(message)
