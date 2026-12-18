package dev.dragonfox.drive.transfer

import android.content.Context
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.ExternalStorageException

internal fun Context.storageMessage(e: ExternalStorageException): String {
    val detail = when (e.code) {
        "auth" -> R.string.ext_auth_error
        "forbidden" -> R.string.ext_forbidden_error
        "path" -> R.string.ext_path_error
        "library_missing" -> R.string.ext_library_missing_error
        "missing" -> R.string.ext_missing_error
        "redirect" -> R.string.ext_redirect_error
        "timeout" -> R.string.ext_timeout_error
        "network" -> R.string.ext_network_error
        "tls" -> R.string.ext_tls_error
        "too_large" -> R.string.ext_too_large_error
        "quota" -> R.string.ext_quota_error
        "rate_limited" -> R.string.ext_rate_limited_error
        "unsupported" -> R.string.ext_unsupported_error
        "locked" -> R.string.ext_locked_error
        "target" -> R.string.ext_target_error
        "invalid_data" -> R.string.ext_invalid_data_error
        "relay" -> R.string.ext_relay_error
        "config" -> return getString(R.string.ext_config_error)
        else -> R.string.ext_provider_error
    }
    val stage = when (e.method) {
        "PUT", "MKCOL", "POST" -> R.string.ext_put_error
        "GET" -> R.string.ext_get_error
        else -> R.string.ext_delete_error
    }
    val message = getString(stage, getString(detail))
    return e.leftover?.let { message + "\n" + getString(R.string.ext_test_leftover, it) } ?: message
}
