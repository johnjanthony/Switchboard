package io.github.johnjanthony.switchboard

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * A list kept in one file. Writing replaces the whole file in one step, so a process that dies
 * leaves the last good one. A file that cannot be read is set aside, and [log] told, with [what]
 * it was. The caller keeps two threads from writing at once.
 */
class JsonListFile<T>(
	private val file: File,
	private val what: String,
	private val toJson: (T) -> JSONObject,
	private val fromJson: (JSONObject) -> T,
	private val log: (String) -> Unit,
) {
	fun write(items: List<T>) {
		val json = JSONArray(items.map(toJson)).toString()
		val temporary = File(file.path + ".tmp")
		FileOutputStream(temporary).use {
			it.write(json.toByteArray())
			it.fd.sync()
		}
		Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
	}

	fun read(): List<T> {
		if (!file.exists()) return emptyList()
		return try {
			val array = JSONArray(file.readText())
			List(array.length()) { fromJson(array.getJSONObject(it)) }
		} catch (e: Exception) {
			val aside = File("${file.path}.damaged-${System.currentTimeMillis()}")
			Files.move(file.toPath(), aside.toPath())
			log("$what could not be read and were set aside as ${aside.name}: $e")
			emptyList()
		}
	}
}

fun JSONObject.stringOrNull(name: String): String? = if (has(name)) getString(name) else null
