package dev.dragonfox.drive.protocol

import org.json.JSONObject

/**
 * The encrypted catalog stores one target byte budget per physical object.
 * A target may span several rows of pixels but never more than one GCM chunk.
 * Keep this calculation aligned with web/src/external when adding formats.
 */
internal class ExternalLayout private constructor(val carrier: String, val targets: IntArray, val dense: Boolean) {
    companion object {
        fun read(file: JSONObject, size: Long): ExternalLayout? {
            if (!file.has("layout")) return null
            val layout = file.getJSONObject("layout")
            val carrier = layout.getString("carrier")
            val dense = layout.readDense()
            val parts = layout.getJSONArray("targets")
            var remaining = size
            var pending = 0
            require(parts.length() > 0) { "缺少存储分片" }
            val targets = IntArray(parts.length()) { index ->
                val value = parts.get(index) as? Number ?: throw IllegalArgumentException("无效的分片大小")
                val target = value.toInt()
                require(value.toDouble() == target.toDouble())
                if (pending == 0) {
                    require(remaining > 0 || index == 0) { "多余的存储分片" }
                    val plain = minOf(remaining, externalChunkSize.toLong()).toInt()
                    pending = plain + 16
                    remaining -= plain
                }
                pending -= minOf(pending, Decoration.geometry(carrier, target, dense).capacity)
                target
            }
            require(pending == 0 && remaining == 0L) { "存储分片不完整" }
            return ExternalLayout(carrier, targets, dense)
        }
    }
}

data class ExternalFolder(
    val id: String, val name: String, val parentId: String? = null, val viewMode: FolderType = FolderType.AUTO,
) {
    internal fun json(): JSONObject = JSONObject().put("id", id).put("name", name).put("parentId", parentId)
        .put("viewMode", viewMode.wire)
}

internal fun JSONObject.externalViewMode(): FolderType {
    if (!has("viewMode")) return FolderType.AUTO
    val mode = requireNotNull(get("viewMode") as? String)
    return requireNotNull(FolderType.entries.find { it.wire == mode }) { "无效的文件夹类型" }
}

internal fun validExternalFolderName(name: String): Boolean =
    name.length in 1..255 && name.isNotBlank() && name == name.trim { it.isWhitespace() || it == '\uFEFF' } && name != "." && name != ".." &&
        name.none { it == '/' || it == '\\' || it.code < 32 || it.code in 127..159 }

internal fun JSONObject.externalParent(): String? = if (has("parentId")) getString("parentId") else null

internal fun readExternalFolders(catalog: JSONObject): List<ExternalFolder> {
    if (!catalog.has("folders")) return emptyList()
    val array = catalog.getJSONArray("folders")
    val folders = List(array.length()) { i ->
        val row = array.getJSONObject(i)
        ExternalFolder(row.getString("id"), row.getString("name"), row.externalParent(), row.externalViewMode())
    }
    validateExternalFolders(folders)
    return folders
}

internal fun validateExternalFolders(folders: List<ExternalFolder>) {
    val index = folders.associateBy { it.id }
    require(index.size == folders.size)
    require(folders.map { it.parentId to it.name }.toSet().size == folders.size) { "已存在同名文件夹" }
    // Validate the entire forest in linear time, without recursion on untrusted depths.
    val visited = mutableSetOf<String>()
    for (folder in folders) {
        require(externalFileId.matches(folder.id) && validExternalFolderName(folder.name))
        var cursor: String? = folder.id
        val path = mutableSetOf<String>()
        while (cursor != null && cursor !in visited) {
            require(path.add(cursor)) { "文件夹层级存在循环" }
            cursor = requireNotNull(index[cursor]) { "缺少上级文件夹" }.parentId
        }
        visited.addAll(path)
    }
}
