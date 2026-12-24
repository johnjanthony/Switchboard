package io.github.johnjanthony.switchboard.listen

import io.github.johnjanthony.switchboard.speech.speechSections
import io.github.johnjanthony.switchboard.speech.splitAtWords

/** About 90 seconds of speech, which the phone makes in about 3. */
const val MAX_TRACK_CHARS = 1300

private const val CHARS_A_SECOND = 15

/** One stretch of a document as the player holds it: a [section], or a [part] of a long one. */
data class Track(val section: Int, val part: Int, val parts: Int, val heading: String, val text: String) {
	val title: String get() = if (parts == 1) heading else "$heading (${part + 1} of $parts)"
}

/**
 * A document as spoken tracks, one per heading, so that next and previous can move by section.
 * What comes before the first heading goes under the document's [title], which is not said.
 * A long section is made in parts, so that the first is ready quickly.
 */
fun tracksOf(title: String, text: String, format: String): List<Track> {
	val said = mutableListOf<Said>()
	// Headings with nothing under them yet.
	var waiting = emptyList<String>()
	for (section in speechSections(text, format)) {
		val headings = waiting + listOfNotNull(section.heading?.let(::asSentence))
		if (section.parts.isEmpty()) {
			waiting = headings
		} else {
			said.add(Said(section.heading ?: title, headings, section.parts))
			waiting = emptyList()
		}
	}
	if (waiting.isNotEmpty()) {
		if (said.isEmpty()) said.add(Said(title, emptyList(), waiting))
		else said[said.lastIndex] = said.last().let { it.copy(parts = it.parts + waiting) }
	}
	return said.flatMapIndexed { index, section ->
		val texts = trackTexts(section)
		texts.mapIndexed { part, text -> Track(index, part, texts.size, section.heading, text) }
	}
}

fun listenSeconds(text: String, format: String): Int = tracksOf("", text, format).sumOf { it.text.length } / CHARS_A_SECOND

private data class Said(val heading: String, val headings: List<String>, val parts: List<String>)

private fun asSentence(heading: String) = if (heading.last() in ".!?:") heading else "$heading."

private fun trackTexts(section: Said): List<String> {
	// Room for the headings, so that they are not left alone in a track of their own.
	val room = MAX_TRACK_CHARS - section.headings.sumOf { it.length + 1 }
	val first = if (room > MAX_TRACK_CHARS / 2) room else MAX_TRACK_CHARS
	val pieces = section.headings.flatMap { splitAtSentences(it, MAX_TRACK_CHARS) } +
		section.parts.flatMapIndexed { index, part -> splitAtSentences(part, if (index == 0) first else MAX_TRACK_CHARS) }
	val texts = mutableListOf(StringBuilder())
	for (piece in pieces) {
		if (texts.last().isNotEmpty() && texts.last().length + 1 + piece.length > MAX_TRACK_CHARS) texts.add(StringBuilder())
		if (texts.last().isNotEmpty()) texts.last().append('\n')
		texts.last().append(piece)
	}
	return texts.map { it.toString() }
}

private val SENTENCE_GAP = Regex("(?<=[.!?])\\s+")

/** At sentence ends into pieces of at most [max] characters, a longer sentence between its words. */
private fun splitAtSentences(paragraph: String, max: Int): List<String> {
	if (paragraph.length <= max) return listOf(paragraph)
	val pieces = mutableListOf<String>()
	for (sentence in paragraph.split(SENTENCE_GAP).flatMap { splitAtWords(it, max) }) {
		val joined = pieces.lastOrNull()?.let { "$it $sentence" }
		if (joined != null && joined.length <= max) pieces[pieces.lastIndex] = joined else pieces.add(sentence)
	}
	return pieces
}
