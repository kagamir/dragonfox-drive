package dev.dragonfox.drive

import android.content.Context
import android.provider.Settings
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.text.AnnotatedString
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.SessionDeadline
import dev.dragonfox.drive.protocol.WireCrypto
import dev.dragonfox.drive.ui.SessionVault
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccountScreenTest {
    @get:Rule
    val screen = createEmptyComposeRule()

    @Test
    fun expiredSessionPromptsForPasswordOfflineAndRemembersOnlyTheSuccessfulLogin() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val preferences = context.getSharedPreferences("drive_auth", Context.MODE_PRIVATE)
        val previousHint = preferences.getString("last_login", null)
        val previousSession = preferences.getString("session", null)
        val vault = SessionVault(context)
        val bootCount = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
        val session = DriveSession("https://127.0.0.1:1", "test-id", "android-user",
            WireCrypto.b64(ByteArray(32)), "example-access", "example-refresh",
            deadline = SessionDeadline(wallMillis = 1L, elapsedMillis = 1L, bootCount = bootCount))
        try {
            vault.save(session)
            ActivityScenario.launch(MainActivity::class.java).use {
                assertLastLogin(session)
                assertNull(SessionVault(context).read())
                screen.onNodeWithTag("auth-server").performTextReplacement("https://other.example.org")
                screen.onNodeWithTag("auth-username").performTextReplacement("other-user")
                screen.onNodeWithTag("auth-switch").performScrollTo().performClick()
                screen.onNodeWithTag("auth-confirm").assertExists()
                screen.onNodeWithTag("auth-switch").performScrollTo().performClick()
                screen.onNodeWithTag("auth-confirm").assertDoesNotExist()
                screen.onNodeWithTag("auth-submit").assertExists()
            }
            ActivityScenario.launch(MainActivity::class.java).use { assertLastLogin(session) }
        } finally {
            preferences.edit().putString("last_login", previousHint).putString("session", previousSession).commit()
        }
    }

    private fun assertLastLogin(session: DriveSession) {
        screen.waitUntil(10_000) { screen.onAllNodesWithTag("auth-server").fetchSemanticsNodes().isNotEmpty() }
        screen.onNodeWithTag("auth-server").assertIsDisplayed().assertTextContains(session.server)
        screen.onNodeWithTag("auth-username").assertTextContains(session.username)
        screen.onNodeWithTag("auth-password").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString(""))
        )
    }
}
