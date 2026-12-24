package io.github.johnjanthony.switchboard.listen

import java.util.Locale

/** What the choice of a voice rests on. [usable]: it is on the phone and needs no network. */
data class VoiceInfo(val name: String, val locale: Locale, val quality: Int, val usable: Boolean)

/**
 * The voice to read with, by name: the one the phone is set to, unless it would send the text to
 * a speech service. Then the best one on the phone in its language, of its country if there is
 * one. Null when the phone has none.
 */
fun chooseVoice(default: VoiceInfo?, all: List<VoiceInfo>, phone: Locale): String? {
	if (default?.usable == true) return default.name
	val wanted = default?.locale ?: phone
	return all.filter { it.usable && it.locale.language == wanted.language }
		.maxWithOrNull(compareBy({ it.locale.country == wanted.country }, { it.quality }))?.name
}
