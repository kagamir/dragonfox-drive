package dev.dragonfox.drive.background

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.SessionClock
import dev.dragonfox.drive.protocol.StatusException
import dev.dragonfox.drive.sync.SyncEngine
import dev.dragonfox.drive.transfer.ManualTransfers
import dev.dragonfox.drive.ui.SessionVault
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

internal class AccountTransfers(
    val client: DriveClient,
    val engine: SyncEngine,
    val manual: ManualTransfers,
    val cloudChanges: MutableStateFlow<Long>,
    private val scope: CoroutineScope,
) {
    fun close() {
        manual.close()
        engine.close()
        scope.cancel()
    }
}

/** One client owns token rotation, the upload journal and transfers for both the UI and scheduled jobs. */
internal class TransferRuntime private constructor(private val app: Context) {
    companion object {
        @Volatile private var instance: TransferRuntime? = null

        fun get(context: Context): TransferRuntime = instance ?: synchronized(this) {
            instance ?: TransferRuntime(context.applicationContext).also { instance = it }
        }
    }

    private val vault = SessionVault(app)
    private val clock = SessionClock(Settings.Global.getInt(app.contentResolver, Settings.Global.BOOT_COUNT, -1),
        SystemClock::elapsedRealtime)
    private val sessionLock = Any()
    private val lifecycle = Mutex()
    private var generation = 0L
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val visibleOwners = mutableSetOf<Any>()
    private val visible = MutableStateFlow(false)
    private val session = MutableStateFlow<AccountTransfers?>(null)
    val current = session.asStateFlow()
    var expired = false
        private set

    private fun writer(id: Long): (DriveSession) -> Unit = { updated ->
        synchronized(sessionLock) { if (generation == id) vault.save(updated) }
    }

    // Called on Main. Invalidate old writers before cancelling any in-flight uploads.
    private fun retire() {
        synchronized(sessionLock) { generation++ }
        val old = session.value
        session.value = null
        old?.close()
    }

    fun setVisible(owner: Any, visible: Boolean) {
        if (visible) visibleOwners.add(owner) else visibleOwners.remove(owner)
        this.visible.value = visibleOwners.isNotEmpty()
        session.value?.let { active ->
            if (active.client.expired) signOut(active.client, expired = true)
            else active.engine.setVisible(this.visible.value)
        }
    }

    private fun attach(client: DriveClient): AccountTransfers {
        val accountScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val accountKey = client.session.server + "\n" + client.session.userId
        val changes = MutableStateFlow(0L)
        lateinit var engine: SyncEngine
        engine = SyncEngine(app, client, accountKey, onChanged = { changes.update { it + 1 } }) { cancel ->
            try {
                ActiveTransferService.acquire(app, progress = {
                    engine.status.value.let { it.completed to it.total }
                }, onStopped = cancel)
            } catch (_: IllegalStateException) {
                // The activity may have just lost foreground eligibility. The system job can retry.
                null
            } catch (_: SecurityException) {
                null
            }
        }
        lateinit var manual: ManualTransfers
        manual = ManualTransfers(app, client, accountScope, onChanged = { changes.update { it + 1 } },
            onExpired = { signOut(client, expired = true) }, beginTransfer = { grants, cancel ->
                ActiveTransferService.acquire(app, progress = {
                    manual.state.value.let { state -> state.total?.let { state.completed to it } }
                }, grants = grants, onStopped = cancel)
            })
        val binding = AccountTransfers(client, engine, manual, changes, accountScope)
        session.value = binding
        expired = false
        engine.setVisible(visible.value)
        accountScope.launch {
            visible.collectLatest { showing ->
                if (!showing) return@collectLatest
                while (isActive) {
                    val next = try {
                        withContext(Dispatchers.IO) { client.renewIfDue() }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (e is StatusException && e.status == 401) {
                            signOut(client, expired = true)
                            return@collectLatest
                        }
                        (client.sessionRemainingMillis() ?: 60_000L).coerceIn(1L, 60_000L)
                    }
                    delay(next)
                }
            }
        }
        accountScope.launch {
            engine.config.collect { cfg ->
                BackgroundSyncJob.update(app, accountKey, cfg.enabled && cfg.localFolders.isNotEmpty(), cfg.intervalSeconds)
            }
        }
        accountScope.launch {
            client.awaitExpiry()
            signOut(client, expired = true)
        }
        return binding
    }

    suspend fun restore(forUi: Boolean = false): AccountTransfers? = withContext(Dispatchers.Main.immediate) {
        lifecycle.withLock {
            val active = session.value
            if (active != null && !forUi && !active.client.expired) return@withLock active
            val saved = withContext(Dispatchers.IO) { synchronized(sessionLock) { vault.read() } }
            val matchingClient = active?.client?.takeIf { client ->
                val s = client.session
                saved != null && s.server == saved.server && s.userId == saved.userId && s.masterKey == saved.masterKey
            }
            val previouslyExpired = matchingClient?.expired == true
            if (matchingClient != null && !previouslyExpired) return@withLock active
            retire()
            if (saved == null) {
                BackgroundSyncJob.cancel(app)
                null
            } else {
                val client = DriveClient(saved, clock, writer(generation))
                if (!previouslyExpired && !client.expired) return@withLock attach(client)
                expired = true
                BackgroundSyncJob.cancel(app)
                withContext(Dispatchers.IO) { synchronized(sessionLock) { vault.clear() } }
                null
            }
        }
    }

    suspend fun authenticate(server: String, username: String, password: String, register: Boolean) =
        withContext(Dispatchers.Main.immediate) {
            lifecycle.withLock {
                check(session.value == null)
                val save = writer(generation)
                val client = withContext(Dispatchers.IO) {
                    if (register) DriveClient.register(server, username, password, clock, save)
                    else DriveClient.login(server, username, password, clock, save)
                }
                attach(client)
            }
        }

    fun signOut(client: DriveClient, expired: Boolean) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) { logout(client, expired) }
    }

    suspend fun logout(client: DriveClient, expired: Boolean) = withContext(Dispatchers.Main.immediate) {
        lifecycle.withLock {
            if (session.value?.client !== client) return@withContext
            this@TransferRuntime.expired = expired
            retire()
            BackgroundSyncJob.cancel(app)
            withContext(NonCancellable + Dispatchers.IO) { synchronized(sessionLock) { vault.clear() } }
        }
        if (!expired) withContext(Dispatchers.IO) { runCatching { client.logout() } }
        Unit
    }

    suspend fun runScheduled(accountBinding: String): Boolean {
        val active = restore() ?: return true
        if (BackgroundSyncJob.binding(active.manual.accountKey) != accountBinding) return true
        return active.engine.runScheduled()
    }
}
