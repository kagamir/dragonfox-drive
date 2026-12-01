package dev.dragonfox.drive.transfer

import android.content.ClipData
import android.content.ContentResolver
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.MediaStore
import android.provider.OpenableColumns
import dev.dragonfox.drive.protocol.filesystemCreatedAt
import java.io.IOException
import java.nio.file.Paths
import java.time.Instant

/** Give the foreground service the same temporary document access as the transfer that started it. */
internal fun transferUriGrants(uris: List<Uri>, additionalFlags: Int = 0): Intent {
    val clip = ClipData.newRawUri(null, uris.first())
    for (index in 1 until uris.size) clip.addItem(ClipData.Item(uris[index]))
    return Intent().apply {
        clipData = clip
        flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or additionalFlags
    }
}

internal data class SafFile(val uri: Uri, val name: String, val mime: String, val size: Long?, val modified: Instant?) {
    val directory: Boolean get() = mime == Document.MIME_TYPE_DIR
}

internal class ImportItem(val file: SafFile, val parent: ImportItem?) {
    val path: String get() = generateSequence(this) { it.parent }.map { it.file.name }.toList().asReversed().joinToString("/")
}

internal class SafDocuments(private val resolver: ContentResolver) {
    private val projection = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)

    private fun name(value: String?): String {
        if (value.isNullOrBlank() || value == "." || value == ".." || '/' in value || '\u0000' in value) {
            throw IOException("Document provider returned an invalid name")
        }
        return value
    }

    private fun nonNegativeLong(cursor: Cursor, column: String): Long? {
        val i = cursor.getColumnIndex(column)
        return if (i >= 0 && !cursor.isNull(i)) cursor.getLong(i).takeIf { it >= 0 } else null
    }

    fun file(uri: Uri): SafFile {
        resolver.query(uri, null, null, null, null)?.use {
            if (it.moveToFirst()) return SafFile(uri, name(it.getString(it.getColumnIndexOrThrow(OpenableColumns.DISPLAY_NAME))), resolver.getType(uri) ?: "application/octet-stream",
                nonNegativeLong(it, OpenableColumns.SIZE), modifiedTime(it))
        }
        throw IOException("Cannot read document information")
    }

    private fun info(tree: Uri, cursor: Cursor): SafFile {
        val id = cursor.getString(cursor.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID))
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
        return SafFile(uri, name(cursor.getString(cursor.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME))),
            cursor.getString(cursor.getColumnIndexOrThrow(Document.COLUMN_MIME_TYPE)) ?: "application/octet-stream",
            nonNegativeLong(cursor, Document.COLUMN_SIZE), modifiedTime(cursor))
    }

    private fun modifiedTime(cursor: Cursor): Instant? {
        val millis = nonNegativeLong(cursor, Document.COLUMN_LAST_MODIFIED)?.takeIf { it > 0 }
        if (millis != null) return Instant.ofEpochMilli(millis)
        // Direct MediaStore URIs use seconds, while the DocumentsContract uses milliseconds.
        val seconds = nonNegativeLong(cursor, MediaStore.MediaColumns.DATE_MODIFIED)?.takeIf { it in 1..Long.MAX_VALUE / 1000 }
        return seconds?.let(Instant::ofEpochSecond)
    }

    fun createdAt(file: SafFile): Instant? {
        // Local system providers can expose the original inode through the granted FD.
        // A cloud provider may instead return a newly downloaded cache file or a pipe.
        if (file.uri.authority !in localAuthorities) return file.modified
        val sourceTime = try {
            resolver.openFileDescriptor(file.uri, "r")?.use { fd ->
                filesystemCreatedAt(Paths.get("/proc/self/fd/${fd.fd}"), file.modified)
            }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        }
        return sourceTime ?: file.modified
    }

    fun tree(tree: Uri, checkActive: () -> Unit): List<ImportItem> {
        val rootUri = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val root = resolver.query(rootUri, projection, null, null, null)?.use { if (it.moveToFirst()) info(tree, it) else null }
            ?: throw IOException("Cannot read selected folder")
        check(root.directory) { "Expected a folder" }
        val items = mutableListOf(ImportItem(root, null))
        var next = 0
        while (next < items.size) {
            checkActive()
            val parent = items[next++]
            if (!parent.file.directory) continue
            val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(parent.file.uri))
            val cursor = resolver.query(childrenUri, projection, null, null, null)
                ?: throw IOException("Cannot list ${parent.path}")
            cursor.use {
                if (it.extras.getBoolean(DocumentsContract.EXTRA_LOADING)) throw IOException("Folder is still loading: ${parent.path}")
                while (it.moveToNext()) {
                    checkActive()
                    val child = info(tree, it)
                    if (child.directory && generateSequence(parent) { p -> p.parent }.any { p -> p.file.uri == child.uri }) {
                        throw IOException("Cyclic document tree")
                    }
                    items.add(ImportItem(child, parent))
                }
            }
        }
        return items
    }

    fun input(uri: Uri) = resolver.openInputStream(uri) ?: throw IOException("Cannot open document for reading")

    fun output(uri: Uri) = resolver.openOutputStream(uri, "wt") ?: throw IOException("Cannot open document for writing")

    fun isEmpty(uri: Uri): Boolean {
        val bytes = resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use {
            if (it.moveToFirst()) nonNegativeLong(it, OpenableColumns.SIZE) else null
        }
        return bytes?.let { it == 0L } ?: input(uri).use { it.read() == -1 }
    }

    fun discardOutput(uri: Uri) {
        try {
            if (DocumentsContract.deleteDocument(resolver, uri)) return
        } catch (_: Exception) { /* Some providers support truncating but not deleting. */ }
        runCatching { output(uri).close() }
    }
}

private val localAuthorities = setOf(MediaStore.AUTHORITY, "com.android.externalstorage.documents",
    "com.android.providers.media.documents", "com.android.providers.downloads.documents")
