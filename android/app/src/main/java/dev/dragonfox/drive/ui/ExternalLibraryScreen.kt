package dev.dragonfox.drive.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.DecorationPolicy

@Composable
internal fun ExternalLibraryScreen(state: ExternalLibraryState, onExit: () -> Unit) {
    val draft = state.draft
    val back = { state.back(onExit) }
    var removeLibrary by remember { mutableStateOf<ExternalLibrary?>(null) }
    LaunchedEffect(state) { state.enter() }
    BackHandler(onBack = back)
    Column(Modifier.fillMaxSize()) {
        HomeHeader(draft?.let { label(if (it.revision == 0L) R.string.ext_add else R.string.ext_edit) }
            ?: label(R.string.ext_libraries), back) {
            if (draft == null) {
                IconButton(onClick = state::refresh, enabled = !state.busy) {
                    Icon(Icons.Outlined.Refresh, label(R.string.df_gallery_refresh))
                }
                IconButton(onClick = { state.edit() }, enabled = !state.busy) {
                    Icon(Icons.Outlined.Add, label(R.string.ext_add))
                }
            }
        }
        if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        state.error?.let {
            Text(it, Modifier.testTag("external-error").padding(horizontal = 16.dp, vertical = 8.dp), color = MaterialTheme.colorScheme.error)
        }
        if (draft != null && state.conflictingEdit) {
            TextButton(enabled = !state.busy, onClick = state::reloadDraft) { Text(label(R.string.ext_reload_settings)) }
        }
        when {
            draft != null -> LibraryEditor(draft, state)
            state.libraries.isEmpty() && !state.busy && state.error == null -> {
                Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(label(R.string.ext_no_libraries), style = MaterialTheme.typography.bodyLarge)
                    Spacer(Modifier.height(12.dp))
                    FilledTonalButton(onClick = { state.edit() }) { Text(label(R.string.ext_add)) }
                }
            }
            else -> LazyColumn {
                items(state.libraries, key = { it.id }) { entry ->
                    var menu by remember { mutableStateOf(false) }
                    ListItem(modifier = Modifier.clickable(enabled = !state.busy) { state.edit(entry) },
                        headlineContent = { Text(entry.name, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                        supportingContent = { Text((if (entry.protocol == "s3") "S3" else "WebDAV") + " · " +
                            label(if (entry.mode == "direct") R.string.ext_direct else R.string.ext_relay) + " · " +
                            remoteLabel(entry.mountParentId?.takeIf { parent -> state.localFolders.any { it.id == parent } },
                                state.localFolders), maxLines = 2, overflow = TextOverflow.Ellipsis) },
                        leadingContent = { Icon(painterResource(R.drawable.df_cloud), null) },
                        trailingContent = {
                            Box {
                                IconButton(enabled = !state.busy, onClick = { menu = true }) {
                                    Icon(Icons.Outlined.MoreVert, label(R.string.df_home_actions_for, entry.name))
                                }
                                DropdownMenu(menu, onDismissRequest = { menu = false }) {
                                    DropdownMenuItem(text = { Text(label(R.string.df_edit)) },
                                        onClick = { menu = false; state.edit(entry) })
                                    DropdownMenuItem(text = { Text(label(R.string.ext_disconnect)) },
                                        enabled = entry.fileCount == 0 && entry.folders.isEmpty(), onClick = { menu = false; removeLibrary = entry })
                                }
                            }
                        })
                }
            }
        }
    }
    removeLibrary?.let { entry ->
        ConfirmExternal(label(R.string.ext_disconnect_name, entry.name), R.string.ext_disconnect, { removeLibrary = null }) {
            removeLibrary = null
            state.remove(entry)
        }
    }
}

@Composable
private fun ConfirmExternal(title: String, verb: Int, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) },
        confirmButton = { TextButton(onClick = confirm) { Text(label(verb)) } },
        dismissButton = { TextButton(onClick = dismiss) { Text(label(R.string.df_cancel)) } })
}

@Composable
private fun LibraryEditor(draft: ExternalLibrary, state: ExternalLibraryState) {
    val busy = state.busy || state.conflictingEdit
    val update = state::update
    val s3 = draft.protocol == "s3"
    val targetEditable = !busy && draft.fileCount == 0 && draft.folders.isEmpty()
    val decoration = rememberDecorationForm(draft.decoration ?: DecorationPolicy(), draft.id, draft.revision)
    val valid = draft.endpoint.isNotBlank() && decoration.valid &&
        (!s3 || (draft.accessKey.isNotBlank() && draft.secretKey.isNotBlank() && draft.bucket.isNotBlank()))
    Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ConfigField(R.string.df_home_name, draft.name, !busy) { update(draft.copy(name = it)) }
        val folders = state.localFolders
        val parent = draft.mountParentId?.takeIf { id -> folders.any { it.id == id } }
        var picking by rememberSaveable(draft.id) { mutableStateOf(false) }
        Text(label(R.string.ext_mount_parent), style = MaterialTheme.typography.titleSmall)
        OutlinedButton(onClick = { picking = true }, enabled = !busy,
            modifier = Modifier.fillMaxWidth().testTag("mount-parent")) {
            Icon(painterResource(R.drawable.df_folder), null)
            Spacer(Modifier.width(8.dp))
            Text(remoteLabel(parent, folders), maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Text(label(R.string.ext_mount_hint), style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (picking) {
            var destination by rememberSaveable { mutableStateOf(parent) }
            AlertDialog(onDismissRequest = { picking = false }, title = { Text(label(R.string.ext_mount_parent)) },
                text = {
                    Column {
                        FolderDestination(destination, folders, null, emptySet(), busy) { destination = it }
                    }
                }, confirmButton = {
                    TextButton(enabled = !busy, modifier = Modifier.testTag("mount-confirm"), onClick = {
                        update(draft.copy(mountParentId = destination))
                        picking = false
                    }) { Text(label(R.string.df_use_destination)) }
                }, dismissButton = {
                    TextButton(onClick = { picking = false }) { Text(label(R.string.df_cancel)) }
                })
        }
        Text(label(R.string.ext_protocol), style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = !s3, enabled = targetEditable, onClick = { update(draft.copy(protocol = "webdav")) },
                label = { Text("WebDAV") })
            FilterChip(selected = s3, enabled = targetEditable, onClick = { update(draft.copy(protocol = "s3")) },
                label = { Text("S3") })
        }
        ConfigField(if (s3) R.string.ext_s3_endpoint else R.string.ext_dav_endpoint, draft.endpoint, targetEditable,
            type = KeyboardType.Uri) { update(draft.copy(endpoint = it)) }
        if (s3) {
            ConfigField(R.string.ext_bucket, draft.bucket, targetEditable) { update(draft.copy(bucket = it)) }
            ConfigField(R.string.ext_prefix, draft.prefix, targetEditable) { update(draft.copy(prefix = it)) }
            ConfigField(R.string.ext_region, draft.region, !busy) { update(draft.copy(region = it)) }
            ConfigField(R.string.ext_key, draft.accessKey, !busy) { update(draft.copy(accessKey = it)) }
            ConfigField(R.string.ext_secret, draft.secretKey, !busy, secret = true) { update(draft.copy(secretKey = it)) }
        } else {
            ConfigField(R.string.df_username, draft.username, !busy) { update(draft.copy(username = it)) }
            ConfigField(R.string.df_password, draft.password, !busy, secret = true) { update(draft.copy(password = it)) }
        }
        Text(label(R.string.ext_route), style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = draft.mode == "direct", enabled = !busy, onClick = { update(draft.copy(mode = "direct")) },
                label = { Text(label(R.string.ext_direct)) })
            FilterChip(selected = draft.mode == "relay", enabled = !busy, onClick = { update(draft.copy(mode = "relay")) },
                label = { Text(label(R.string.ext_relay)) })
        }
        Text(label(when {
            draft.mode == "direct" -> R.string.ext_direct_hint
            s3 -> R.string.ext_s3_relay_hint
            else -> R.string.ext_dav_relay_hint
        }), style = MaterialTheme.typography.bodyMedium)
        HorizontalDivider()
        DecorationFields(decoration, enabled = !busy)
        if (!s3 && !decoration.flat) {
            Text(label(R.string.ext_dav_buckets), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        val policy = if (decoration.valid) decoration.policy().takeIf { it.active } else null
        Text(label(R.string.storage_library_upgrade), style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        val config = if (!valid) null else draft.copy(
            decoration = policy, name = draft.name.trim(), endpoint = draft.endpoint.trim(),
            bucket = if (s3) draft.bucket.trim() else "", prefix = if (s3) draft.prefix else "",
            region = if (s3) draft.region.trim().ifEmpty { "us-east-1" } else "",
            username = if (s3) "" else draft.username, password = if (s3) "" else draft.password,
            accessKey = if (s3) draft.accessKey else "", secretKey = if (s3) draft.secretKey else "",
        )
        val tested = config?.sameConnection(state.tested) == true
        Text(label(if (tested) R.string.ext_test_ok else R.string.ext_test_hint),
            style = MaterialTheme.typography.bodySmall,
            color = if (tested) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedButton(enabled = valid && !busy, onClick = { config?.let(state::test) },
            modifier = Modifier.fillMaxWidth()) {
            Text(label(if (state.testing) R.string.ext_testing else R.string.ext_test))
        }
        Button(enabled = valid && draft.name.isNotBlank() && !busy, onClick = { config?.let(state::save) },
            modifier = Modifier.fillMaxWidth()) { Text(label(R.string.ext_save)) }
    }
}

@Composable
private fun ConfigField(title: Int, value: String, enabled: Boolean, secret: Boolean = false,
    type: KeyboardType = KeyboardType.Text, change: (String) -> Unit) {
    OutlinedTextField(value, change, Modifier.fillMaxWidth().testTag("external-field-$title"), enabled = enabled, label = { Text(label(title)) },
        singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = if (secret) KeyboardType.Password else type),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None)
}
