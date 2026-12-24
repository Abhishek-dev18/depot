package com.depot.app.storage

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import com.depot.app.transport.OfferedFile
import java.io.File
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * The files picked to be shared, kept between runs.
 *
 * They were held only in memory, so a restart, an update, or Android
 * closing the app to free memory un-shared everything without a word, and
 * the browser found an empty list.
 */
object OfferStore {

    private const val PREFS = "depot.offers"
    private const val KEY = "depot.offers.json"
    private const val COPIES = "offered"

    private fun copies(context: Context) = File(context.filesDir, COPIES).apply { mkdirs() }

    /**
     * Makes one picked file servable without reading it into memory.
     *
     * The picker's permission can be kept, so the file is read from where
     * it lives each time it is asked for. One that arrives some other way,
     * shared into Depot from another app, carries a permission that lapses,
     * so that one is copied into the app's own storage: to disk, never to
     * memory, so its size is limited by free space and not by the heap.
     */
    fun take(context: Context, uri: Uri): OfferedFile {
        val resolver = context.contentResolver
        var name = "file"
        var size = -1L
        resolver.query(uri, null, null, null, null)?.use { c ->
            if (!c.moveToFirst()) return@use
            val nameAt = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val sizeAt = c.getColumnIndex(OpenableColumns.SIZE)
            if (nameAt >= 0) c.getString(nameAt)?.let { name = it }
            if (sizeAt >= 0 && !c.isNull(sizeAt)) size = c.getLong(sizeAt)
        }
        // The provider's own type, passed on so the browser can preview a
        // file whose name carries no extension — which is what Photos and
        // Drive hand back.
        val mime = resolver.getType(uri)

        val kept = runCatching {
            resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }.isSuccess
        // Needs a size too: the listing shows it before anything is read.
        if (kept && size >= 0) return inPlace(context, uri, name, size, mime)

        // Named by a random id, so two of one name cannot overwrite each other.
        val copy = File(copies(context), UUID.randomUUID().toString())
        try {
            resolver.openInputStream(uri)?.use { input ->
                copy.outputStream().use { output -> input.copyTo(output) }
            } ?: throw IllegalStateException("could not open $name")
        } catch (e: Exception) {
            copy.delete()
            throw e
        }
        return copied(copy, name, mime)
    }

    private fun inPlace(context: Context, uri: Uri, name: String, size: Long, mime: String?): OfferedFile {
        val resolver = context.applicationContext.contentResolver
        return OfferedFile(
            name,
            size,
            mime,
            release = {
                runCatching { resolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            },
            source = "uri:$uri",
        ) {
            resolver.openInputStream(uri) ?: throw IllegalStateException("$name is no longer readable")
        }
    }

    private fun copied(copy: File, name: String, mime: String?) = OfferedFile(
        name,
        copy.length(),
        mime,
        release = { copy.delete() },
        source = "copy:${copy.name}",
    ) { copy.inputStream() }

    fun save(context: Context, files: List<OfferedFile>) {
        val array = JSONArray()
        for (f in files) {
            val source = f.source ?: continue
            array.put(JSONObject().put("name", f.name).put("size", f.size).put("mime", f.mime).put("source", source))
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, array.toString()).apply()
    }

    /** What was on offer last time and can still be read. */
    fun load(context: Context): List<OfferedFile> {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
        val array = runCatching { JSONArray(raw ?: "[]") }.getOrDefault(JSONArray())
        val readable = context.contentResolver.persistedUriPermissions
            .filter { it.isReadPermission }
            .map { it.uri.toString() }
            .toSet()
        val files = (0 until array.length()).mapNotNull { i ->
            val o = array.optJSONObject(i) ?: return@mapNotNull null
            val name = o.optString("name").ifEmpty { return@mapNotNull null }
            val mime = if (o.isNull("mime")) null else o.optString("mime")
            val source = o.optString("source")
            when {
                source.startsWith("uri:") -> source.removePrefix("uri:").takeIf { it in readable }?.let {
                    inPlace(context, Uri.parse(it), name, o.optLong("size"), mime)
                }
                source.startsWith("copy:") -> File(copies(context), source.removePrefix("copy:"))
                    .takeIf { it.isFile && it.parentFile == copies(context) }
                    ?.let { copied(it, name, mime) }
                else -> null
            }
        }
        // Copies nothing refers to any more, here and where they used to be.
        val wanted = files.mapNotNull { it.source }.toSet()
        copies(context).listFiles()?.filterNot { "copy:${it.name}" in wanted }?.forEach { it.delete() }
        File(context.cacheDir, COPIES).deleteRecursively()
        return files
    }
}
