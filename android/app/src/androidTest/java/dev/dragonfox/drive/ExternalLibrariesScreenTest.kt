package dev.dragonfox.drive

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.dragonfox.drive.protocol.DecorationPolicy
import dev.dragonfox.drive.protocol.DriveClient
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.ExternalLibraries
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

    @Test fun settingsSaveAndRootBrowserSeeTheSameAccountLibrary() {
        val server = InstrumentationRegistry.getArguments().getString("syncServer")
        assumeNotNull(server)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val client = DriveClient.register(requireNotNull(server), "ext_" + UUID.randomUUID().toString().take(12),
            UUID.randomUUID().toString()) {}
        val vault = SessionVault(context)
        val original = vault.read()
        try {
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
                screen.onNodeWithText("S3").performScrollTo().performClick()
                screen.onNodeWithTag("external-field-${R.string.ext_bucket}").assertExists()
                screen.onNodeWithTag("external-field-${R.string.ext_secret}").assertExists()
                screen.onNodeWithText("WebDAV").performScrollTo().performClick()
                screen.onNodeWithTag("external-field-${R.string.ext_secret}").assertDoesNotExist()
                field(R.string.df_home_name, "Archive")
                field(R.string.ext_dav_endpoint, "https://127.0.0.1/dav/")
                screen.onNodeWithText(context.getString(R.string.ext_relay)).performScrollTo().performClick()
                screen.onNodeWithText(context.getString(R.string.ext_dav_relay_hint)).performScrollTo().assertIsDisplayed()
                screen.onNodeWithText("PNG").performScrollTo().performClick()
                // The relay rejects loopback before dialing. Both actions must keep the draft unpublished.
                val api = ExternalLibraries(client)
                for (action in listOf(R.string.ext_test, R.string.ext_save)) {
                    val button = hasText(context.getString(action)) and isEnabled()
                    screen.onNode(button).performScrollTo().performClick()
                    screen.waitUntil(30_000) {
                        screen.onAllNodesWithTag("external-error").fetchSemanticsNodes().isNotEmpty() &&
                            screen.onAllNodes(button).fetchSemanticsNodes().isNotEmpty()
                    }
                    assertEquals(0, api.snapshot().size)
                }

                // A name-only edit of an existing library must still work while the provider is offline.
                api.save(ExternalLibrary("Old archive", "https://127.0.0.1/dav/", mode = "relay",
                    decoration = DecorationPolicy(carrier = "png")))
                screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
                screen.waitUntil(30_000) { screen.onAllNodesWithText("Old archive").fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithContentDescription(context.getString(R.string.df_home_actions_for, "Old archive")).performClick()
                screen.onNodeWithText(context.getString(R.string.df_edit)).performClick()
                field(R.string.df_home_name, "Archive")
                screen.onNodeWithText(context.getString(R.string.ext_save)).performScrollTo().performClick()
                screen.waitUntil(30_000) { screen.onAllNodesWithText("Archive").fetchSemanticsNodes().isNotEmpty() &&
                    screen.onAllNodesWithText(context.getString(R.string.ext_save)).fetchSemanticsNodes().isEmpty() }
                val stored = api.snapshot().keys.single()
                assertEquals("Archive", stored.name)
                assertEquals("relay", stored.mode)
                assertEquals("webdav", stored.protocol)
                assertEquals("png", stored.decoration?.carrier)

                screen.onNodeWithContentDescription(context.getString(R.string.df_back)).performClick()
                screen.onNodeWithTag("tab-home").performClick()
                screen.onNodeWithTag("home-external-libraries").performClick()
                screen.waitUntil(30_000) { screen.onAllNodesWithText("Archive").fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText("Archive").performClick()
                val empty = context.getString(R.string.ext_no_files)
                screen.waitUntil(30_000) { screen.onAllNodesWithText(empty).fetchSemanticsNodes().isNotEmpty() }
                scenario.recreate()
                screen.waitUntil(30_000) { screen.onAllNodesWithText(empty).fetchSemanticsNodes().isNotEmpty() }
                screen.onNodeWithText("Archive").assertIsDisplayed()

                // The provider is deliberately unreachable. Creating a folder only updates the encrypted catalog.
                screen.onNodeWithContentDescription(context.getString(R.string.df_home_new_folder)).performClick()
                screen.onNode(hasSetTextAction()).performTextReplacement("Trips")
                screen.onNodeWithText(context.getString(R.string.df_home_create)).performClick()
                val trips = hasText("Trips") and hasClickAction() and isEnabled()
                screen.waitUntil(30_000) { screen.onAllNodes(trips).fetchSemanticsNodes().isNotEmpty() }
                screen.onNode(trips).performClick()
                screen.onNodeWithText(context.getString(R.string.df_empty_drive_folder)).assertIsDisplayed()
                assertEquals("Trips", api.snapshot().keys.single().folders.single().name)
            }
        } finally {
            if (original == null) vault.clear() else vault.save(original)
            client.logout()
        }
    }
}
