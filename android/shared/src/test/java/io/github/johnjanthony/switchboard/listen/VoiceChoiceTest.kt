package io.github.johnjanthony.switchboard.listen

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.util.Locale

class VoiceChoiceTest {
	private val local = VoiceInfo("us-local", Locale.US, quality = 300, usable = true)
	private val better = VoiceInfo("us-better", Locale.US, quality = 400, usable = true)
	private val british = VoiceInfo("gb-best", Locale.UK, quality = 500, usable = true)
	private val german = VoiceInfo("de", Locale.GERMANY, quality = 500, usable = true)
	private val network = VoiceInfo("us-network", Locale.US, quality = 500, usable = false)

	@Test fun `the phone's own choice is kept when it works without a network`() {
		assertEquals("us-local", chooseVoice(local, listOf(better, local, network), Locale.US))
	}

	@Test fun `a voice that needs the network gives way to the best of its language on the phone`() {
		assertEquals("us-better", chooseVoice(network, listOf(network, german, british, local, better), Locale.US))
		assertEquals("another country of the language, if need be", "gb-best", chooseVoice(network, listOf(network, german, british), Locale.US))
	}

	@Test fun `with none of its language there is none`() {
		assertNull(chooseVoice(network, listOf(network, german), Locale.US))
	}

	@Test fun `an engine without a chosen voice gets one of the phone's language`() {
		assertEquals("de", chooseVoice(null, listOf(local, german), Locale.GERMANY))
	}
}
