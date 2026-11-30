package dev.dragonfox.drive.ui

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import dev.dragonfox.drive.protocol.DriveSession
import dev.dragonfox.drive.protocol.SessionDeadline
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

internal data class LoginHint(val server: String, val username: String)

/** Both the session and the two fields remembered after sign-out are encrypted at rest. */
internal class SessionVault(context: Context) {
    private val preferences = context.getSharedPreferences("drive_auth", Context.MODE_PRIVATE)
    private val alias = "dragonfox.account.key.v1"
    private var savedLogin: LoginHint? = null

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
    }

    private fun decrypt(record: String): JSONArray {
        val (iv, data) = record.split(".", limit = 2)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
        return JSONArray(String(cipher.doFinal(Base64.decode(data, Base64.NO_WRAP)), Charsets.UTF_8))
    }

    fun read(): DriveSession? {
        val fields = preferences.getString("session", null)?.let(::decrypt) ?: return null
        val session = DriveSession(server = fields.getString(0), userId = fields.getString(1), username = fields.getString(2),
            masterKey = fields.getString(3), accessToken = fields.getString(4), refreshToken = fields.getString(5),
            pendingUploads = fields.optJSONArray(6)?.let { pending ->
                (0 until pending.length()).map { pending.getString(it) }.toSet()
            } ?: emptySet(), rotationId = if (fields.isNull(7)) null else fields.getString(7),
            deadline = if (fields.isNull(8)) null else fields.getJSONObject(8).let {
                SessionDeadline(it.getLong("wall_ms"), it.getLong("elapsed_ms"), it.getInt("boot_count"))
            })
        // Older installations stored the login fields only inside the active session.
        val hint = LoginHint(session.server, session.username)
        if (!preferences.contains("last_login")) {
            check(preferences.edit().putLogin(hint).commit())
        }
        savedLogin = hint
        return session
    }

    private fun encrypt(fields: JSONArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
        val body = Base64.encodeToString(cipher.doFinal(fields.toString().toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
        return "$iv.$body"
    }

    private fun SharedPreferences.Editor.putLogin(hint: LoginHint): SharedPreferences.Editor =
        putString("last_login", encrypt(JSONArray(listOf(hint.server, hint.username))))

    fun save(session: DriveSession) {
        val fields = JSONArray(listOf(session.server, session.userId, session.username, session.masterKey,
            session.accessToken, session.refreshToken, JSONArray(session.pendingUploads.toList()), session.rotationId))
        session.deadline?.let {
            fields.put(JSONObject().put("wall_ms", it.wallMillis)
                .put("elapsed_ms", it.elapsedMillis).put("boot_count", it.bootCount))
        }
        val edit = preferences.edit().putString("session", encrypt(fields))
        val hint = LoginHint(session.server, session.username)
        if (hint != savedLogin) edit.putLogin(hint)
        check(edit.commit())
        savedLogin = hint
    }

    fun lastLogin(): LoginHint? {
        val fields = preferences.getString("last_login", null)?.let(::decrypt) ?: return null
        return LoginHint(fields.getString(0), fields.getString(1))
    }

    fun clear() {
        check(preferences.edit().remove("session").commit())
        savedLogin = null
    }
}
