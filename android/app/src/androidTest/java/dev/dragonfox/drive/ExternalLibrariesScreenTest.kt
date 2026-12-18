package dev.dragonfox.drive

import android.view.WindowInsets
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.dragonfox.drive.protocol.DecorationPolicy
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.ExternalLibraries
import dev.dragonfox.drive.sync.SyncConfig
import dev.dragonfox.drive.sync.SyncStorage
import dev.dragonfox.drive.ui.SessionVault
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ExternalLibrariesScreenTest {
    @get:Rule val screen = createEmptyComposeRule()

    private fun awaitEnabled(matcher: SemanticsMatcher): SemanticsNodeInteraction {
        val enabled = matcher and isEnabled()
        screen.waitUntil(30_000) { screen.onAllNodes(enabled).fetchSemanticsNodes().isNotEmpty() }
        return screen.onNode(enabled)
    }

    private fun openSettings() {
        awaitEnabled(hasTestTag("tab-account")).performClick()
        screen.onNode(hasScrollAction()).performScrollToNode(hasTestTag("account-external-libraries"))
        screen.onNodeWithTag("account-external-libraries").performClick()
    }

    @Test fun disconnectAndReconnectKeepTheFolderAndSavedBackupDestination() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = DriveClient.register(requireNotNull(server), "detach_" + UUID.randomUUID().toString().take(12),
            UUID.randomUUID().toString()) {}
        val vault = SessionVault(context)
        val original = vault.read()
        try {
            val api = ExternalLibraries(client)
            // This address cannot pass a provider probe. Both operations only need the account API.
            val library = ExternalLibrary("Archive", "https://127.0.0.1/dav/", mode = "relay")
            api.save(library)
            val folder = api.createFolder(api.snapshot().keys.single(), "Camera")
            val mount = "mount:" + library.id
            val target = "$mount:$folder"
            val storage = SyncStorage(context, client.session.server + "\n" + client.session.userId)
            try { storage.save(SyncConfig(remoteFolderId = target)) } finally { storage.close() }
            vault.save(client.session)
            ActivityScenario.launch(MainActivity::class.java).use {
                fun checkSync(label: String) {
                    awaitEnabled(hasTestTag("tab-sync")).performClick()
                    screen.onNode(hasScrollAction()).performScrollToNode(hasText(label))
                    screen.onNodeWithText(label).assertIsDisplayed()
                }
                val disconnect = hasTestTag("external-disconnect-" + library.id)
                val back = context.getString(R.string.df_back)
                val reconnect = hasTestTag("external-reconnect-" + library.id)
                awaitEnabled(hasTestTag("home-row-$mount")).assertIsDisplayed()
                openSettings()
                awaitEnabled(disconnect).assertTextEquals(context.getString(R.string.ext_disconnect)).performClick()
                screen.onNodeWithText(context.getString(R.string.ext_disconnect_message)).assertIsDisplayed()
                screen.onNodeWithTag("external-confirm-disconnect").performClick()
                awaitEnabled(reconnect).assertTextEquals(context.getString(R.string.ext_reconnect)).assertIsDisplayed()
                screen.onNodeWithText(context.getString(R.string.ext_disconnected), substring = true).assertExists()
                assertEquals(0, api.snapshot().size)
                assertEquals(folder, api.snapshot(includeDisconnected = true).keys.single().folders.single().id)

                screen.onNodeWithContentDescription(back).performClick()
                awaitEnabled(hasTestTag("tab-home")).performClick()
                awaitEnabled(hasText(context.getString(R.string.df_empty_drive_folder))).assertIsDisplayed()
                screen.onNodeWithTag("home-row-$mount").assertDoesNotExist()
                checkSync(context.getString(R.string.df_destination_unavailable))

                openSettings()
                awaitEnabled(reconnect).performClick()
                awaitEnabled(disconnect).assertIsDisplayed()
                assertEquals(folder, api.snapshot().keys.single().folders.single().id)
                screen.onNodeWithContentDescription(back).performClick()
                checkSync(context.getString(R.string.df_external_destination, "/Archive/Camera"))
                awaitEnabled(hasTestTag("tab-home")).performClick()
                awaitEnabled(hasTestTag("home-row-$mount")).performClick()
                awaitEnabled(hasTestTag("home-row-$target")).assertTextContains("Camera")
            }
        } finally {
            if (original == null) vault.clear() else vault.save(original)
            client.logout()
        }
    }

    @Test fun deleteRequiresConfirmationForConnectedAndDisconnectedNonemptyLibraries() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = DriveClient.register(requireNotNull(server), "retire_" + UUID.randomUUID().toString().take(12),
            UUID.randomUUID().toString()) {}
        val vault = SessionVault(context)
        val original = vault.read()
        try {
            val api = ExternalLibraries(client)
            val connected = ExternalLibrary("Archive", "https://127.0.0.1/dav/", mode = "relay")
            val disconnected = ExternalLibrary("Backup", "https://127.0.0.1/backup/", mode = "relay")
            val libraries = listOf(connected, disconnected)
            for (library in libraries) {
                api.save(library)
                api.createFolder(api.snapshot().keys.single { it.id == library.id }, "Camera")
            }
            api.setDisconnected(api.snapshot().keys.single { it.id == disconnected.id }, true)
            vault.save(client.session)
            ActivityScenario.launch(MainActivity::class.java).use {
                awaitEnabled(hasTestTag("home-row-mount:" + connected.id)).assertIsDisplayed()
                openSettings()
                for ((index, library) in libraries.withIndex()) {
                    val delete = hasTestTag("external-delete-" + library.id)
                    awaitEnabled(delete).assertTextEquals(context.getString(R.string.df_home_delete)).performClick()
                    screen.onNodeWithText(context.getString(R.string.ext_delete_name, library.name)).assertIsDisplayed()
                    screen.onNodeWithText(context.getString(R.string.ext_delete_message)).assertIsDisplayed()
                    screen.onNodeWithText(context.getString(R.string.df_cancel)).performClick()
                    val retained = api.snapshot(includeDisconnected = true).keys.single { it.id == library.id }
                    assertEquals("Camera", retained.folders.single().name)
                    assertEquals(library == disconnected, retained.disconnected)
                    awaitEnabled(delete).performClick()
                    screen.onNodeWithTag("external-confirm-delete")
                        .assertTextEquals(context.getString(R.string.ext_delete_index)).performClick()
                    screen.waitUntil(30_000) { screen.onAllNodes(delete).fetchSemanticsNodes().isEmpty() }
                    assertEquals(libraries.drop(index + 1).map { it.id },
                        api.snapshot(includeDisconnected = true).keys.map { it.id })
                }
                awaitEnabled(hasText(context.getString(R.string.ext_no_libraries))).assertIsDisplayed()
                screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
                awaitEnabled(hasTestTag("tab-home")).performClick()
                awaitEnabled(hasText(context.getString(R.string.df_empty_drive_folder))).assertIsDisplayed()
                screen.onNodeWithTag("home-row-mount:" + connected.id).assertDoesNotExist()
            }
        } finally {
            if (original == null) vault.clear() else vault.save(original)
            client.logout()
        }
    }

    @Test fun moveAnEmptyFolderIntoAMountAndUseItAsASyncDestination() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = DriveClient.register(requireNotNull(server), "move_" + UUID.randomUUID().toString().take(12),
            UUID.randomUUID().toString()) {}
        val vault = SessionVault(context)
        val original = vault.read()
        try {
            val parent = client.createFolder(null, "Backups")
            val source = client.createFolder(null, "Camera")
            val api = ExternalLibraries(client)
            // An empty folder only needs the encrypted catalog. No provider is reachable.
            val library = ExternalLibrary("Archive", "https://127.0.0.1/dav/", mountParentId = parent.id)
            api.save(library)
            val mount = "mount:" + library.id
            vault.save(client.session)
            ActivityScenario.launch(MainActivity::class.java).use {
                fun click(tag: String) {
                    val enabled = hasTestTag(tag) and isEnabled()
                    screen.waitUntil(30_000) { screen.onAllNodes(enabled).fetchSemanticsNodes().isNotEmpty() }
                    screen.onNode(enabled).performClick()
                }
                fun edit(tag: String) {
                    screen.onNode(hasScrollAction()).performScrollToNode(hasTestTag(tag))
                    click(tag)
                }
                click("home-more-" + source.id)
                click("home-move")
                click("home-destination-" + parent.id)
                click("home-destination-$mount")
                screen.onNodeWithText(context.getString(R.string.df_move_across)).assertIsDisplayed()
                click("home-confirm")
                screen.waitUntil(30_000) { screen.onAllNodesWithTag("home-confirm").fetchSemanticsNodes().isEmpty() }
                assertEquals(listOf(parent.id), client.listFolders().map { it.id })
                val updated = api.snapshot().keys.single()
                val moved = updated.folders.single()
                assertEquals(source.name, moved.name)

                click("tab-sync")
                edit("sync-edit")
                edit("sync-cloud")
                click("sync-destination-" + parent.id)
                click("sync-destination-$mount")
                click("sync-destination-$mount:" + moved.id)
                click("sync-use-destination")
                val selected = context.getString(R.string.df_external_destination, "/Backups/Archive/Camera")
                screen.onNode(hasScrollAction()).performScrollToNode(hasText(selected))
                screen.onNodeWithText(selected).assertIsDisplayed()

                // A stale selection must not become an implicit upload to the local root.
                api.deleteFolder(updated, moved.id)
                edit("sync-cloud")
                val missing = context.getString(R.string.df_destination_unavailable)
                screen.waitUntil(30_000) { screen.onAllNodesWithText(missing).fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithTag("sync-use-destination").assertIsNotEnabled()
            }
        } finally {
            if (original == null) vault.clear() else vault.save(original)
            client.logout()
        }
    }

    @Test fun libraryMountAppearsInsideTheChosenFolderInHome() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = DriveClient.register(requireNotNull(server), "ext_" + UUID.randomUUID().toString().take(12),
            UUID.randomUUID().toString()) {}
        val vault = SessionVault(context)
        val original = vault.read()
        try {
            val parent = client.createFolder(null, "Travel")
            vault.save(client.session)
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                screen.waitUntil(30_000) { screen.onAllNodesWithTag("tab-account").fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithTag("tab-account").performClick()
                screen.onNode(hasScrollAction()).performScrollToNode(hasTestTag("account-external-libraries"))
                screen.onNodeWithTag("account-external-libraries").performClick()
                val add = context.getString(R.string.ext_add)
                screen.waitUntil(30_000) { screen.onAllNodesWithText(add).fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText(add).performClick()
                fun field(label: Int, value: String) {
                    screen.onNodeWithTag("external-field-$label")
                        .performScrollTo().performTextReplacement(value)
                }
                fun dismissKeyboard() {
                    val ime = WindowInsets.Type.ime()
                    scenario.onActivity { it.window.insetsController?.hide(ime) }
                    screen.waitUntil(5_000) {
                        var visible = false
                        scenario.onActivity { visible = it.window.decorView.rootWindowInsets?.isVisible(ime) == true }
                        !visible
                    }
                }
                screen.onNodeWithText("S3").performScrollTo().performClick()
                screen.onNodeWithTag("external-field-${R.string.ext_bucket}").assertExists()
                screen.onNodeWithTag("external-field-${R.string.ext_secret}").assertExists()
                screen.onNodeWithText("WebDAV").performScrollTo().performClick()
                screen.onNodeWithTag("external-field-${R.string.ext_secret}").assertDoesNotExist()
                // Check the credential notice before focusing an input. Scroll the next
                // heading into view so the notice is clear of the viewport edge.
                screen.onNodeWithText(context.getString(R.string.ext_relay)).performScrollTo().performClick()
                screen.onNodeWithText(context.getString(R.string.storage_title)).performScrollTo()
                screen.onNodeWithText(context.getString(R.string.ext_dav_relay_hint)).assertIsDisplayed()
                val flat = context.getString(R.string.storage_flat)
                screen.onNodeWithText(flat).performScrollTo().assertIsOff()
                val dense = context.getString(R.string.storage_dense)
                screen.onNodeWithText(dense).assertDoesNotExist()
                screen.onNodeWithText("PNG").assertTextContains("≈50.0%").performScrollTo().performClick()
                val upgrade = context.getString(R.string.storage_library_upgrade)
                screen.onNodeWithText(dense).performScrollTo().assertIsOff().performClick().assertIsOn()
                screen.onNodeWithText(upgrade).assertExists()
                screen.onNodeWithText("PNG").assertTextContains("≈99.9%")
                screen.onNodeWithText("BMP").assertTextContains(">99.9%")
                field(R.string.df_home_name, "Archive")
                field(R.string.ext_dav_endpoint, "https://127.0.0.1/dav/")
                dismissKeyboard()
                // The relay rejects loopback before dialing. Both actions must keep the draft unpublished.
                val api = ExternalLibraries(client)
                val rejection = context.getString(R.string.ext_put_error, context.getString(R.string.ext_target_error))
                for (action in listOf(R.string.ext_test, R.string.ext_save)) {
                    val button = hasText(context.getString(action)) and isEnabled()
                    screen.onNode(button).performScrollTo().performClick()
                    screen.waitUntil(30_000) {
                        screen.onAllNodesWithTag("external-error").fetchSemanticsNodes().isNotEmpty() &&
                            screen.onAllNodes(button).fetchSemanticsNodes().isNotEmpty()
                    }
                    screen.onNodeWithTag("external-error").assertTextEquals(rejection).assertIsDisplayed()
                    assertEquals(0, api.snapshot().size)
                }

                // Editing a mount and its storage layout must work while the provider is offline.
                api.save(ExternalLibrary("Old archive", "https://127.0.0.1/dav/", mode = "relay",
                    decoration = DecorationPolicy(shape = true, carrier = "png", dense = true,
                        minKiB = 512, maxKiB = 1536)))
                screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
                screen.waitUntil(30_000) { screen.onAllNodesWithText("Old archive").fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText(context.getString(R.string.df_edit)).performClick()
                screen.onNodeWithTag("storage-field-${R.string.storage_min}").assertTextContains("512")
                screen.onNodeWithTag("storage-field-${R.string.storage_max}").assertTextContains("1536")
                screen.onNodeWithText(context.getString(R.string.storage_curve, 512, 1536)).assertExists()
                screen.onNodeWithText(flat).performScrollTo().assertIsOff().performClick().assertIsOn()
                screen.onNodeWithTag("mount-parent").performScrollTo().performClick()
                screen.onNodeWithTag("home-destination-" + parent.id).performClick()
                screen.onNodeWithTag("mount-confirm").performClick()
                screen.onNodeWithTag("mount-parent").assertTextContains("/Travel")
                field(R.string.df_home_name, "Archive")
                dismissKeyboard()
                screen.onNodeWithText(context.getString(R.string.ext_save)).performScrollTo().performClick()
                screen.waitUntil(30_000) { screen.onAllNodesWithText("Archive").fetchSemanticsNodes().isNotEmpty() &&
                    screen.onAllNodesWithText(context.getString(R.string.ext_save)).fetchSemanticsNodes().isEmpty() }
                val stored = api.snapshot().keys.single()
                assertEquals("Archive", stored.name)
                assertEquals(parent.id, stored.mountParentId)
                assertEquals(true, stored.decoration?.flat)
                assertEquals("relay", stored.mode)
                assertEquals("webdav", stored.protocol)
                assertEquals("png", stored.decoration?.carrier)
                assertEquals(true, stored.decoration?.dense)
                assertEquals(512, stored.decoration?.minKiB)
                assertEquals(1536, stored.decoration?.maxKiB)

                screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
                screen.onNodeWithTag("tab-home").performClick()
                fun openFolder(name: String) {
                    val row = hasText(name) and hasClickAction() and isEnabled()
                    screen.waitUntil(30_000) { screen.onAllNodes(row).fetchSemanticsNodes().isNotEmpty() }
                    screen.onNode(row).performClick()
                }
                val travel = hasText("Travel") and hasClickAction() and isEnabled()
                screen.waitUntil(30_000) { screen.onAllNodes(travel).fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText("Archive").assertDoesNotExist()
                screen.onNode(travel).performClick()
                openFolder("Archive")
                val empty = context.getString(R.string.df_empty_drive_folder)
                screen.waitUntil(30_000) { screen.onAllNodesWithText(empty).fetchSemanticsNodes().isNotEmpty() }
                scenario.recreate()
                screen.waitUntil(30_000) { screen.onAllNodesWithText(empty).fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText("Archive").assertIsDisplayed()
                screen.onNodeWithText("/Travel/Archive").assertIsDisplayed()

                // The provider is deliberately unreachable. Creating a folder only updates the encrypted catalog.
                screen.onNodeWithTag("home-add").performClick()
                screen.onNodeWithTag("home-new-folder").performClick()
                screen.onNodeWithTag("home-name").performTextReplacement("Trips")
                screen.onNodeWithTag("home-confirm").performClick()
                openFolder("Trips")
                screen.onNodeWithText(empty).assertIsDisplayed()
                screen.onNodeWithText("/Travel/Archive/Trips").assertIsDisplayed()
                assertEquals("Trips", api.snapshot().keys.single().folders.single().name)
                assertEquals(listOf(parent.id), client.listFolders().map { it.id })
                val back = context.getString(R.string.df_back)
                screen.onNodeWithContentDescription(back).performClick()
                screen.onNodeWithContentDescription(back).performClick()
                screen.onNodeWithText("/Travel").assertIsDisplayed()
                screen.onNodeWithText("Archive").assertIsDisplayed()
            }
        } finally {
            if (original == null) vault.clear() else vault.save(original)
            client.logout()
        }
    }
}
