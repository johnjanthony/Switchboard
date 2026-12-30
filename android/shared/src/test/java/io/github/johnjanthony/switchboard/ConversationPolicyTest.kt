package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ChannelMessage
import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.ConversationRow
import io.github.johnjanthony.switchboard.network.ConversationSummary
import io.github.johnjanthony.switchboard.network.Pending
import io.github.johnjanthony.switchboard.network.WidgetRing
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationPolicyTest {

	private fun row(
		id: String,
		title: String = "T",
		hidden: Boolean = false,
		lastActivityAt: String = "",
		pending: Map<String, Pending> = emptyMap(),
		members: List<ConversationMember> = emptyList(),
		unread: Int = 0,
		pendingResponses: Int = 0,
		state: String = "active",
	) = ConversationRow(
		summary = ConversationSummary(
			id = id,
			title = title,
			state = state,
			members = members,
			lastActivityAt = lastActivityAt,
			hidden = hidden,
			unreadCount = unread,
			pendingResponses = pendingResponses,
		),
		pendingQuestions = pending,
	)

	@Test
	fun `sentinel id is synthetic, real conv id is not`() {
		assertTrue(isSyntheticConversation("_admin"))
		assertFalse(isSyntheticConversation("conv-1"))
	}

	@Test
	fun `bulk respond label uses title, falling back to roster when blank`() {
		assertEquals("Reviewing PR", bulkRespondSectionLabel("Reviewing PR", "Claude, Claude 2"))
		assertEquals("Claude, Claude 2", bulkRespondSectionLabel("", "Claude, Claude 2"))
		assertEquals("Claude", bulkRespondSectionLabel("   ", "Claude"))
	}

	@Test
	fun `attach firebase listeners only when authed and not already attached`() {
		assertTrue(shouldAttachFirebaseListeners(hasAuthedUser = true, alreadyAttached = false))
		assertFalse(shouldAttachFirebaseListeners(hasAuthedUser = false, alreadyAttached = false))
		assertFalse(shouldAttachFirebaseListeners(hasAuthedUser = true, alreadyAttached = true))
		assertFalse(shouldAttachFirebaseListeners(hasAuthedUser = false, alreadyAttached = true))
	}

	private fun member(cliSessionId: String, sender: String = "Claude") =
		ConversationMember(cliSessionId = cliSessionId, sender = sender)

	private fun ring(pct: Double, status: String = "live") =
		WidgetRing(pct = pct, model = "opus", status = status)

	@Test
	fun `ringForMember matches by cliSessionId`() {
		val rings = mapOf("s1" to ring(0.4), "s2" to ring(0.9))
		assertEquals(ring(0.9), ringForMember(member("s2"), rings))
	}

	@Test
	fun `ringForMember returns null when no ring matches`() {
		assertEquals(null, ringForMember(member("nope"), mapOf("s1" to ring(0.4))))
	}

	@Test
	fun `ringForMember returns null when cliSessionId is blank`() {
		assertEquals(null, ringForMember(member(""), mapOf("s1" to ring(0.4))))
	}

	@Test
	fun `ringForMember returns null against an empty rings map`() {
		assertEquals(null, ringForMember(member("s1"), emptyMap()))
	}

	@Test
	fun `ringSeverity matches Watchtower and Operator thresholds`() {
		assertEquals(RingSeverity.RED, ringSeverity(0.85))    // > 0.80
		assertEquals(RingSeverity.AMBER, ringSeverity(0.80))  // not > 0.80, but >= 0.50
		assertEquals(RingSeverity.AMBER, ringSeverity(0.50))
		assertEquals(RingSeverity.GREEN, ringSeverity(0.49))
		assertEquals(RingSeverity.NONE, ringSeverity(null))
	}

	@Test
	fun `listRowContextRing returns the highest-fill member ring when above 50 percent`() {
		val rings = mapOf("s1" to ring(0.62), "s2" to ring(0.83))
		val members = listOf(member("s1"), member("s2"))
		assertEquals(ring(0.83), listRowContextRing(members, rings))
	}

	@Test
	fun `listRowContextRing suppresses fills at or below 50 percent`() {
		val rings = mapOf("s1" to ring(0.40), "s2" to ring(0.50))
		val members = listOf(member("s1"), member("s2"))
		// 0.50 is amber in the popover, but the list stays quiet until strictly above 50%.
		assertEquals(null, listRowContextRing(members, rings))
	}

	@Test
	fun `listRowContextRing returns null when no member has a ring`() {
		assertEquals(null, listRowContextRing(listOf(member("x"), member("y")), mapOf("s1" to ring(0.9))))
	}

	private fun conv(id: String, state: String) = ConversationSummary(
		id = id, title = id, state = state, members = emptyList(), lastActivityAt = "",
	)

	@Test
	fun `pickerTargets keeps only active conversations`() {
		val all = listOf(conv("a", "active"), conv("b", "ended"), conv("c", "active"))
		assertEquals(listOf("a", "c"), pickerTargets(all).map { it.id })
	}

	@Test
	fun `unread zeroes only for the open row in the foreground`() {
		assertTrue(shouldZeroUnreadOnArrival("conv-1", "conv-1", appForeground = true))
	}

	@Test
	fun `no zero when the app is backgrounded on the conversation`() {
		assertFalse(shouldZeroUnreadOnArrival("conv-1", "conv-1", appForeground = false))
	}

	@Test
	fun `no zero for a non-selected row or no selection`() {
		assertFalse(shouldZeroUnreadOnArrival("conv-2", "conv-1", appForeground = true))
		assertFalse(shouldZeroUnreadOnArrival(null, "conv-1", appForeground = true))
	}

	@Test
	fun `no zero for the synthetic admin row`() {
		assertFalse(shouldZeroUnreadOnArrival(ADMIN_CONVERSATION_ID, ADMIN_CONVERSATION_ID, appForeground = true))
	}

	private fun notice(text: String) = ChannelMessage(sender = "system", type = "notify", text = text)

	@Test
	fun `latest message preview is the newest message on one line`() {
		val messages = listOf(
			"-a" to notice("Old notice"),
			"-b" to notice("Cannot spawn: unknown model 'x'.\nPick one of: sonnet, opus"),
		)
		assertEquals("Cannot spawn: unknown model 'x'. Pick one of: sonnet, opus", latestMessagePreview(messages))
	}

	@Test
	fun `no admin row once every notice is gone`() {
		// Operator dismissals (T-264) and the 168h prune remove notices; an empty
		// Admin row must disappear rather than linger with nothing to show.
		assertEquals(null, adminConversationRow(emptyList()))
	}

	@Test
	fun `admin row orders notices by push id and previews the newest`() {
		val row = adminConversationRow(listOf("-b" to notice("second"), "-a" to notice("first")))!!
		assertEquals(ADMIN_CONVERSATION_ID, row.id)
		assertEquals("Admin", row.title)
		assertEquals(listOf("-a", "-b"), row.messages.map { it.first })
		assertEquals("second", row.preview)
	}

	@Test fun `the only open question is selected`() {
		assertEquals("a", questionToAnswer(selected = null, opened = null, open = setOf("a")))
	}

	@Test fun `a question that replaced the selected one is selected`() {
		assertEquals("b", questionToAnswer(selected = "a", opened = null, open = setOf("b")))
	}

	@Test fun `a second question does not take the selection from the first`() {
		assertEquals("a", questionToAnswer(selected = "a", opened = null, open = setOf("a", "b")))
	}

	@Test fun `several open questions and none selected wait for a tap`() {
		assertEquals(null, questionToAnswer(selected = "gone", opened = null, open = setOf("a", "b")))
	}

	@Test fun `the question opened from its notification is selected among several`() {
		assertEquals("b", questionToAnswer(selected = "a", opened = "b", open = setOf("a", "b")))
	}

	@Test fun `an opened question that has ended does not hold the selection`() {
		assertEquals("a", questionToAnswer(selected = null, opened = "gone", open = setOf("a")))
		assertEquals(null, questionToAnswer(selected = "a", opened = "a", open = emptySet()))
	}

	@Test fun `the chats count is of conversations, not of messages`() {
		assertEquals(2, chatsBadgeCount(listOf(row("a", unread = 5), row("b", pendingResponses = 1), row("c"))))
	}

	@Test fun `a hidden conversation is not counted`() {
		assertEquals(0, chatsBadgeCount(listOf(row("a", hidden = true, unread = 3))))
	}

	@Test fun `an ended conversation with unread messages is counted`() {
		assertEquals(1, chatsBadgeCount(listOf(row("a", state = "ended", unread = 1))))
	}

	@Test fun `nothing waiting counts as none`() {
		assertEquals(0, chatsBadgeCount(listOf(row("a"), row("b"))))
		assertEquals(0, chatsBadgeCount(emptyList()))
	}

	@Test fun `the admin row adds nothing to the chats count`() {
		assertEquals(0, chatsBadgeCount(listOfNotNull(adminConversationRow(listOf("-a" to notice("first"))))))
	}
}
