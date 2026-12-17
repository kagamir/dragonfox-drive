package dev.dragonfox.drive.ui

import android.content.ActivityNotFoundException
import android.text.format.Formatter
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource as label
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.dragonfox.drive.R
import dev.dragonfox.drive.protocol.ExternalFile
import dev.dragonfox.drive.protocol.ExternalLibrary
import dev.dragonfox.drive.protocol.ExternalFolder
import dev.dragonfox.drive.protocol.DecorationPolicy
import dev.dragonfox.drive.protocol.validExternalFolderName

@Composable
internal fun ExternalLibraryScreen(state: ExternalLibraryState, onExit: () -> Unit) {
    val library = state.selected
    val draft = state.draft
    val context = LocalContext.current
    val back = { state.back(onExit) }
    var removeLibrary by remember { mutableStateOf<ExternalLibrary?>(null) }
    var deleteFile by remember { mutableStateOf<ExternalFile?>(null) }
    var pickerLibrary by rememberSaveable { mutableStateOf<String?>(null) }
    var pickerFolder by rememberSaveable { mutableStateOf<String?>(null) }
    var createFolder by rememberSaveable { mutableStateOf(false) }
    var deleteFolder by remember { mutableStateOf<ExternalFolder?>(null) }
    var pickerFile by rememberSaveable { mutableStateOf<String?>(null) }
    val upload = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) {
            if (library != null && library.id == pickerLibrary && pickerFolder == state.folderId && !state.busy)
                state.upload(library, uris)
            else state.report(context.getString(R.string.ext_pick_again))
        }
        pickerLibrary = null
    }
    val download = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val target = state.files.find { it.id == pickerFile }
        if (uri != null) {
            if (library != null && library.id == pickerLibrary && target != null && !state.busy)
                state.download(library, target, uri)
            else state.report(context.getString(R.string.ext_pick_again))
        }
        pickerFile = null
        pickerLibrary = null
    }
    fun launchPicker(libraryId: String, file: ExternalFile? = null) {
        pickerLibrary = libraryId
        pickerFolder = state.folderId
        pickerFile = file?.id
        try {
            if (file == null) upload.launch(arrayOf("*/*")) else download.launch(file.name)
        } catch (_: ActivityNotFoundException) {
            pickerLibrary = null
            pickerFile = null
            state.report(context.getString(R.string.transfer_no_picker))
        }
    }
    LaunchedEffect(state) { if (pickerLibrary == null) state.enter() }
    BackHandler(onBack = back)
    Column(Modifier.fillMaxSize()) {
        HomeHeader(draft?.let { label(if (it.revision == 0L) R.string.ext_add else R.string.ext_edit) }
            ?: state.folder?.name ?: library?.name ?: label(R.string.ext_libraries), back) {
            if (draft == null) {
                IconButton(onClick = state::refresh, enabled = !state.busy) {
                    Icon(Icons.Outlined.Refresh, label(R.string.df_gallery_refresh))
                }
                if (library == null) {
                    IconButton(onClick = { state.edit() }, enabled = !state.busy) {
                        Icon(Icons.Outlined.Add, label(R.string.ext_add))
                    }
                } else {
                    IconButton(onClick = { createFolder = true }, enabled = !state.busy && pickerLibrary == null) {
                        Icon(Icons.Outlined.Add, label(R.string.df_home_new_folder))
                    }
                    TextButton(onClick = { launchPicker(library.id) }, enabled = !state.busy && pickerLibrary == null) {
                        Text(label(R.string.ext_upload))
                    }
                }
            }
        }
        if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (state.transferring) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(label(R.string.ext_transferring), Modifier.weight(1f))
                TextButton(onClick = state::cancelTransfer) { Text(label(R.string.df_cancel)) }
            }
            TransferNotificationPermission()
        }
        state.error?.let {
            Text(it, Modifier.testTag("external-error").padding(horizontal = 16.dp, vertical = 8.dp), color = MaterialTheme.colorScheme.error)
        }
        if (draft != null && state.conflictingEdit) {
            TextButton(enabled = !state.busy, onClick = state::reloadDraft) { Text(label(R.string.ext_reload_settings)) }
        }
        when {
            draft != null -> LibraryEditor(draft, state)
            library != null -> {
                val children = library.folders.filter { it.parentId == state.folderId }
                val files = state.files.filter { it.parentId == state.folderId }
                val occupied = remember(library.folders, state.files) {
                    (library.folders.mapNotNull { it.parentId } + state.files.mapNotNull { it.parentId }).toSet()
                }
                if (files.isEmpty() && children.isEmpty() && !state.busy && state.error == null) {
                    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                        Text(label(if (state.folderId == null) R.string.ext_no_files else R.string.df_empty_drive_folder))
                    }
                } else LazyColumn {
                    items(children, key = { "folder-" + it.id }) { child ->
                        ListItem(modifier = Modifier.clickable(enabled = !state.busy) { state.enterFolder(child.id) },
                            headlineContent = { Text(child.name, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                            leadingContent = { Icon(painterResource(R.drawable.df_folder), null, tint = MaterialTheme.colorScheme.primary) },
                            trailingContent = {
                                if (child.id !in occupied) TextButton(enabled = !state.busy, onClick = { deleteFolder = child }) {
                                    Text(label(R.string.df_home_delete), color = MaterialTheme.colorScheme.error)
                                }
                            })
                    }
                    items(files, key = { it.id }) { file ->
                        var menu by remember { mutableStateOf(false) }
                        ListItem(headlineContent = { Text(file.name, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                            supportingContent = { Text(if (file.deleting) label(R.string.ext_deleting)
                                else Formatter.formatShortFileSize(context, file.size)) },
                            leadingContent = { Icon(painterResource(R.drawable.df_local_file), null) },
                            trailingContent = {
                                Box {
                                    IconButton(enabled = !state.busy, onClick = { menu = true }) {
                                        Icon(Icons.Outlined.MoreVert, label(R.string.df_home_actions_for, file.name))
                                    }
                                    DropdownMenu(menu, onDismissRequest = { menu = false }) {
                                        DropdownMenuItem(text = { Text(label(R.string.df_home_download)) }, enabled = !file.deleting,
                                            onClick = { menu = false; launchPicker(library.id, file) })
                                        DropdownMenuItem(text = { Text(label(if (file.deleting) R.string.ext_retry_delete
                                            else R.string.df_home_delete)) }, onClick = { menu = false; deleteFile = file })
                                    }
                                }
                            })
                    }
                }
            }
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
                    ListItem(modifier = Modifier.clickable(enabled = !state.busy) { state.open(entry) },
                        headlineContent = { Text(entry.name, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                        supportingContent = { Text((if (entry.protocol == "s3") "S3" else "WebDAV") + " · " +
                            label(if (entry.mode == "direct") R.string.ext_direct else R.string.ext_relay)) },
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
    if (library != null && createFolder) {
        var name by rememberSaveable { mutableStateOf("") }
        val clean = name.trim()
        val valid = validExternalFolderName(clean) && library.folders.none { it.parentId == state.folderId && it.name == clean }
        AlertDialog(onDismissRequest = { createFolder = false }, title = { Text(label(R.string.df_home_new_folder)) },
            text = {
                OutlinedTextField(name, { name = it }, label = { Text(label(R.string.df_home_name)) }, singleLine = true,
                    isError = name.isNotBlank() && !valid)
            },
            confirmButton = {
                TextButton(enabled = !state.busy && valid, onClick = {
                    createFolder = false
                    state.createFolder(library, clean)
                }) { Text(label(R.string.df_home_create)) }
            },
            dismissButton = { TextButton(onClick = { createFolder = false }) { Text(label(R.string.df_cancel)) } })
    }
    deleteFolder?.let { folder ->
        if (library != null) ConfirmExternal(label(R.string.df_home_delete_one, folder.name), R.string.df_home_delete,
            { deleteFolder = null }) { deleteFolder = null; state.deleteFolder(library, folder.id) }
    }
    removeLibrary?.let { entry ->
        ConfirmExternal(label(R.string.ext_disconnect_name, entry.name), R.string.ext_disconnect, { removeLibrary = null }) {
            removeLibrary = null
            state.remove(entry)
        }
    }
    deleteFile?.let { file ->
        if (library != null) ConfirmExternal(label(R.string.df_home_delete_one, file.name), R.string.df_home_delete,
            { deleteFile = null }) { deleteFile = null; state.delete(library, file) }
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
        val policy = if (decoration.valid) decoration.policy().takeIf { it.active } else null
        if (decoration.dense || policy?.customBounds == true) {
            Text(label(R.string.storage_library_upgrade), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error)
        }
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
