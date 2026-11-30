package dev.dragonfox.drive

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.SessionDeadline
import dev.dragonfox.drive.ui.LoginHint
import dev.dragonfox.drive.ui.SessionVault
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SessionVaultTest {
    @Test
    fun sessionSurvivesReopenAndIsRemovedOnLogout() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val preferences = context.getSharedPreferences("drive_auth", Context.MODE_PRIVATE)
        val previousHint = preferences.getString("last_login", null)
        val previousSession = preferences.getString("session", null)
        val vault = SessionVault(context)
        val session = DriveSession("https://drive.example.org", "test-id", "test-user",
            "example-master-key", "example-access-token", "example-refresh-token", rotationId = "a".repeat(32))
        try {
            vault.save(session)
            val record = preferences.getString("session", null)!!
            listOf(session.masterKey, session.accessToken, session.refreshToken).forEach {
                assertFalse(record.contains(it))
            }
            // Simulate an installation that predates remembering the login fields.
            preferences.edit().remove("last_login").commit()
            val restored = SessionVault(context).read()!!
            assertEquals(session.masterKey, restored.masterKey)
            assertEquals(session.refreshToken, restored.refreshToken)
            assertEquals(session.rotationId, restored.rotationId)
            assertNull(restored.deadline)
            assertEquals(session.server, restored.server)
            vault.clear()
            assertNull(SessionVault(context).read())
            assertEquals(LoginHint(session.server, session.username), SessionVault(context).lastLogin())
            val hint = preferences.getString("last_login", null)!!
            listOf(session.server, session.username, session.masterKey, session.accessToken, session.refreshToken).forEach {
                assertFalse(hint.contains(it))
            }

            val next = DriveSession("https://second.example.org", "second-id", "second-user",
                "second-key", "second-access", "second-refresh",
                deadline = SessionDeadline(wallMillis = 1_800_000_000_000L, elapsedMillis = 850_000L, bootCount = 3))
            vault.save(next)
            assertEquals(next.deadline, SessionVault(context).read()!!.deadline)
            vault.clear()
            assertEquals(LoginHint(next.server, next.username), SessionVault(context).lastLogin())
        } finally {
            preferences.edit().putString("last_login", previousHint).putString("session", previousSession).commit()
        }
    }
}
