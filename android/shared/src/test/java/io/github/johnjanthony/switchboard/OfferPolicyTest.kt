package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ChannelMessage
import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.Pending
import io.github.johnjanthony.switchboard.reply.ReplyTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfferPolicyTest {
	private fun msg(sender: String, type: String = "notify", offers: List<String>? = null) = ChannelMessage(sender = sender, type = type, text = "t", suggestions = offers)
	private fun live(rows: List<Pair<String, ChannelMessage>>, asking: Set<String> = emptySet(), taken: Set<String> = emptySet(), sending: Boolean = false, active: Boolean = true) =
		liveOffers(rows, asking, taken, sending, active)
	private val offer = "-b" to msg("A", offers = listOf("Merge it", "Leave it"))

	@Test fun `an agent's newest message offers its replies, an older one does not`() {
		assertEquals(mapOf("-b" to listOf("Merge it", "Leave it")), live(listOf("-a" to msg("A", offers = listOf("Old")), offer)))
	}

	@Test fun `anything newer from that agent ends the offer`() {
		for (type in listOf("notify", "question", "agent_msg", "document")) assertEquals(emptyMap<String, List<String>>(), live(listOf(offer, "-c" to msg("A", type))))
	}

	@Test fun `anything of his after it ends the offer, wherever the row is shown`() {
		assertEquals(emptyMap<String, List<String>>(), live(listOf("-c" to msg("John", "human"), offer)))
		assertEquals(mapOf("-b" to listOf("Merge it", "Leave it")), live(listOf("-a" to msg("John", "human"), offer)))
	}

	@Test fun `another agent's message leaves it, and two agents may each offer`() {
		val other = "-c" to msg("B", offers = listOf("Run them"))
		assertEquals(setOf("-b", "-c"), live(listOf(offer, other)).keys)
		assertEquals(setOf("-b"), live(listOf(offer, "-c" to msg("B"))).keys)
	}

	@Test fun `no offer while that agent asks, once taken, while his words are on their way, or in an ended conversation`() {
		assertTrue(live(listOf(offer), asking = setOf("A")).isEmpty())
		assertEquals(setOf("-b"), live(listOf(offer), asking = setOf("B")).keys)
		assertTrue(live(listOf(offer), taken = setOf("-b")).isEmpty())
		assertTrue(live(listOf(offer), sending = true).isEmpty())
		assertTrue(live(listOf(offer), active = false).isEmpty())
	}

	@Test fun `an agent asks while a question is open that a message to it would close`() {
		fun question(sender: String, cancelled: Boolean = false, background: Boolean = false) =
			Pending(sender, "r-$sender", "Which?", cancelled = cancelled, background = background)
		assertEquals(setOf("A"), askingSenders(listOf(question("A"), question("B", background = true), question("C", cancelled = true))))
		assertEquals(setOf("A"), askingSenders(listOf(question("A", background = true), question("A"))))
		assertEquals(emptySet<String>(), askingSenders(emptyList()))
	}

	@Test fun `only a notice offers`() {
		assertTrue(live(listOf("-b" to msg("A", "question", listOf("Yes", "No")))).isEmpty())
		assertTrue(live(listOf("-b" to msg("A", offers = emptyList()))).isEmpty())
	}

	@Test fun `a reply names the one member of that name`() {
		val members = listOf(ConversationMember("sid-a", "A"), ConversationMember("sid-b", "B"))
		assertEquals(ReplyTo("c1", "-b", "notify", null, "sid-a", "A", null), offerReplyTo("c1", "-b", "A", members))
		assertNull(offerReplyTo("c1", "-b", "A", members + ConversationMember("sid-a2", "A")).sessionId)
		assertNull(offerReplyTo("c1", "-b", "C", members).sessionId)
		assertNull(offerReplyTo("c1", "-b", "A", listOf(ConversationMember("", "A"))).sessionId)
	}

	@Test fun `his words are on their way until they arrive, or will not`() {
		fun send(state: PendingSendState) = listOf(PendingSend("k", "x", null, state))
		assertFalse(areWordsOnTheirWay(emptyList(), isReplyQueued = false))
		assertTrue(areWordsOnTheirWay(emptyList(), isReplyQueued = true))
		for (state in listOf(PendingSendState.SENDING, PendingSendState.OFFLINE, PendingSendState.NOT_PICKED_UP)) assertTrue("$state", areWordsOnTheirWay(send(state), false))
		for (state in listOf(PendingSendState.EXPIRED, PendingSendState.NOT_DELIVERED)) assertFalse("$state", areWordsOnTheirWay(send(state), false))
		assertTrue(areWordsOnTheirWay(send(PendingSendState.NOT_DELIVERED) + send(PendingSendState.SENDING), false))
	}

	@Test fun `a reply in the queue names its conversation, and a typed message is none`() {
		assertEquals("c1", queuedReplyConversation(mapOf("via" to "notification", "conversation_id" to "c1", "text" to "x")))
		assertNull(queuedReplyConversation(mapOf("conversation_id" to "c1", "text" to "x")))
		assertNull(queuedReplyConversation(mapOf("via" to "notification", "conversation_id" to "", "text" to "x")))
		assertNull(queuedReplyConversation("x"))
	}
}
