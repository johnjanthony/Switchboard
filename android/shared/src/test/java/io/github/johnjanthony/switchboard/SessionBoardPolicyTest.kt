package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.RegistrySession
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionBoardPolicyTest {

	private fun rec(
		state: String = "idle",
		lastEventAt: String = "2026-07-07T12:00:00+00:00",
		name: String? = null,
		sender: String? = null,
		cwd: String = "C:\\Work\\Switchboard",
		inTool: Boolean = false,
		awaitingApproval: Boolean = false,
		waitingFor: String? = null,
	) = RegistrySession(
		cliSessionId = "s1",
		cwd = cwd,
		state = state,
		lastEventAt = lastEventAt,
		name = name,
		sender = sender,
		inTool = inTool,
		awaitingApproval = awaitingApproval,
		waitingFor = waitingFor,
	)

	// --- sessionBoardLabel ---

	@Test
	fun `label uses name when present`() {
		assertEquals("My Session", sessionBoardLabel(rec(name = "My Session", sender = "Claude Win")))
	}

	@Test
	fun `label falls back to sender when name is blank`() {
		assertEquals("Claude Win", sessionBoardLabel(rec(name = "   ", sender = "Claude Win")))
	}

	@Test
	fun `label falls back to cwd tail when name and sender are blank`() {
		assertEquals("Switchboard", sessionBoardLabel(rec(name = null, sender = "", cwd = "C:\\Work\\Switchboard")))
	}

	@Test
	fun `label falls back to unknown when name, sender, and cwd are all blank`() {
		assertEquals("(unknown)", sessionBoardLabel(rec(name = null, sender = null, cwd = "")))
	}

	// --- cwdTail ---

	@Test
	fun `cwdTail takes the last segment across backslashes`() {
		assertEquals("Switchboard", cwdTail("C:\\Work\\Switchboard"))
	}

	@Test
	fun `cwdTail takes the last segment across forward slashes`() {
		assertEquals("project", cwdTail("/home/user/project"))
	}

	@Test
	fun `cwdTail handles mixed separators`() {
		assertEquals("Sub", cwdTail("C:\\Work/Switchboard\\Sub"))
	}

	@Test
	fun `cwdTail ignores a trailing separator`() {
		assertEquals("Switchboard", cwdTail("C:\\Work\\Switchboard\\"))
	}

	@Test
	fun `cwdTail is empty for a blank cwd`() {
		assertEquals("", cwdTail(""))
	}

	// --- parseIsoMs ---

	@Test
	fun `parseIsoMs is null for a null or blank string`() {
		assertEquals(null, parseIsoMs(null))
		assertEquals(null, parseIsoMs(""))
		assertEquals(null, parseIsoMs("   "))
	}

	@Test
	fun `parseIsoMs is null for an unparseable string`() {
		assertEquals(null, parseIsoMs("not-a-date"))
	}

	@Test
	fun `parseIsoMs accepts the server plus-offset format and the client Z format`() {
		val fromServer = parseIsoMs("2026-07-07T12:00:00+00:00")
		val fromClient = parseIsoMs("2026-07-07T12:00:00Z")
		assertTrue(fromServer != null)
		// Both notations name the same UTC instant; parsing (not string comparison) proves it.
		assertEquals(fromServer, fromClient)
	}

	// --- sessionNeedsAttention ---

	@Test
	fun `an open permission dialog needs attention whatever the ack`() {
		val r = rec(state = "active", inTool = true, awaitingApproval = true)
		assertTrue(sessionNeedsAttention(r, ackIso = "2026-07-07T12:00:01Z"))
	}

	@Test
	fun `needs attention when idle and never acked`() {
		assertTrue(sessionNeedsAttention(rec(state = "idle"), ackIso = null))
	}

	@Test
	fun `does not need attention when the ack is after the last event`() {
		val r = rec(state = "idle", lastEventAt = "2026-07-07T12:00:00+00:00")
		assertFalse(sessionNeedsAttention(r, ackIso = "2026-07-07T12:00:01Z"))
	}

	@Test
	fun `needs attention is true for a plus-offset event one second after a Z ack`() {
		// lastEventAt (server, +00:00) is genuinely one real second after ackIso (client nowIso, Z).
		// A naive lexicographic compare of the two raw strings happens to agree here (verified
		// empirically: for a real, nonzero time delta the offset suffix never becomes the
		// deciding character), but the contract requires parsing via parseIsoMs regardless -
		// this only becomes load-bearing at ties (equal instants sort unequal as raw strings) or
		// if a non-UTC offset ever entered the mix. This test guards the parsed-comparison path.
		val ackIso = "2026-07-07T12:00:00Z"
		val r = rec(state = "idle", lastEventAt = "2026-07-07T12:00:01+00:00")
		assertTrue(sessionNeedsAttention(r, ackIso))
	}

	@Test
	fun `does not need attention for a non-idle state`() {
		assertFalse(sessionNeedsAttention(rec(state = "active"), ackIso = null))
	}

	@Test
	fun `an active session in a tool does not need attention`() {
		assertFalse(sessionNeedsAttention(rec(state = "active", inTool = true), ackIso = null))
	}

	@Test
	fun `does not need attention when lastEventAt is unparseable`() {
		assertFalse(sessionNeedsAttention(rec(state = "idle", lastEventAt = "garbage"), ackIso = null))
	}

	// --- sessionMark: what a session waits for at its terminal ---

	private val waitingTexts = mapOf(
		"plan approval" to "plan to approve",
		"permission prompt" to "needs permission",
		"input needed" to "question at the terminal",
		"dialog open" to "dialog open",
		"goal proposal" to "goal to confirm",
		"worker request" to "waiting at the terminal",
	)

	@Test
	fun `mark words what the session waits on`() {
		for ((word, text) in waitingTexts) {
			assertEquals(word, text, sessionMark(rec(state = "active", waitingFor = word)))
		}
	}

	@Test
	fun `there is no mark without an approval or a wait`() {
		assertNull(sessionMark(rec(state = "active")))
	}

	@Test
	fun `the approval mark is shown and not the wait`() {
		val r = rec(state = "active", awaitingApproval = true, waitingFor = "permission prompt")
		assertEquals("needs approval", sessionMark(r))
	}

	@Test
	fun `an ended or lost session has no waiting mark`() {
		for (state in listOf("ended", "lost")) {
			val r = rec(state = state, waitingFor = "dialog open")
			assertNull(state, sessionMark(r))
			assertFalse(state, sessionNeedsAttention(r, ackIso = null))
		}
	}

	// --- sessionStateText: the detail sheet's State line ---

	private val handingOff = rec(state = "active").copy(handoffRequestedAt = "2026-07-07T12:00:00+00:00", stateDetail = "Bash")

	@Test
	fun `the state line shows the mark while a handoff is under way`() {
		val r = handingOff.copy(waitingFor = "permission prompt")
		assertEquals("needs permission · Bash", sessionStateText(r, stopping = false))
	}

	@Test
	fun `the state line says a handoff is under way when there is no mark`() {
		assertEquals("Handing off...", sessionStateText(handingOff, stopping = false))
	}

	@Test
	fun `a stop goes before the mark on the state line`() {
		assertEquals("Stopping...", sessionStateText(handingOff.copy(waitingFor = "dialog open"), stopping = true))
	}

	@Test
	fun `the state line is the state and its detail otherwise`() {
		assertEquals("idle", sessionStateText(rec(), stopping = false))
		assertEquals("active · Bash", sessionStateText(rec(state = "active").copy(stateDetail = "Bash"), stopping = false))
	}

	@Test
	fun `a waiting session needs attention whatever the ack`() {
		for (state in listOf("active", "idle", "awaiting_agent")) {
			val r = rec(state = state, waitingFor = "plan approval")
			assertTrue(state, sessionNeedsAttention(r, ackIso = "2026-07-07T12:00:01Z"))
		}
	}

	@Test
	fun `badge count includes a waiting session`() {
		val sessions = mapOf(
			"s1" to rec(state = "active", waitingFor = "input needed"),
			"s2" to rec(state = "active"),
		)
		assertEquals(1, sessionBadgeCount(sessions, acks = emptyMap()))
	}

	// --- sessionWakeLabel ---

	@Test
	fun `wake label for awaiting_agent`() {
		assertEquals("wakes instantly", sessionWakeLabel(rec(state = "awaiting_agent")))
	}

	@Test
	fun `wake label for awaiting_human`() {
		assertEquals("wakes on next phone answer", sessionWakeLabel(rec(state = "awaiting_human")))
	}

	@Test
	fun `wake label for active`() {
		assertEquals("wakes at end of current turn", sessionWakeLabel(rec(state = "active")))
	}

	@Test
	fun `wake label for idle`() {
		assertEquals("wakes on your next prompt", sessionWakeLabel(rec(state = "idle")))
	}

	@Test
	fun `wake label for ended and lost`() {
		assertEquals("Resume into conversation", sessionWakeLabel(rec(state = "ended")))
		assertEquals("Resume into conversation", sessionWakeLabel(rec(state = "lost")))
	}

	@Test
	fun `wake label is blank for an unrecognized state`() {
		assertEquals("", sessionWakeLabel(rec(state = "weird")))
	}

	// --- isSessionSelectable / isSessionResumable ---

	@Test
	fun `live states are selectable but not resumable`() {
		for (state in listOf("active", "idle", "awaiting_human", "awaiting_agent")) {
			assertTrue("state=$state should be selectable", isSessionSelectable(rec(state = state)))
			assertFalse("state=$state should not be resumable", isSessionResumable(rec(state = state)))
		}
	}

	@Test
	fun `terminal states with a cwd are selectable and resumable`() {
		for (state in listOf("ended", "lost")) {
			val r = rec(state = state, cwd = "C:\\Work\\Switchboard")
			assertTrue("state=$state should be selectable", isSessionSelectable(r))
			assertTrue("state=$state should be resumable", isSessionResumable(r))
		}
	}

	@Test
	fun `terminal states without a cwd are neither selectable nor resumable`() {
		for (state in listOf("ended", "lost")) {
			val r = rec(state = state, cwd = "")
			assertFalse("state=$state should not be selectable", isSessionSelectable(r))
			assertFalse("state=$state should not be resumable", isSessionResumable(r))
		}
	}

	// --- partitionSessionBoard ---

	@Test
	fun `partition floats a session awaiting approval above a fresher but acked idle session`() {
		val waiting = rec(state = "active", awaitingApproval = true, lastEventAt = "2026-07-07T10:00:00+00:00")
		val fresherAckedIdle = rec(state = "idle", lastEventAt = "2026-07-07T13:00:00+00:00")
		val sessions = mapOf("s-waiting" to waiting, "s-fresh" to fresherAckedIdle)
		val acks = mapOf("s-fresh" to "2026-07-07T13:00:01Z")

		val (live, _) = partitionSessionBoard(sessions, acks)

		assertEquals(listOf(waiting, fresherAckedIdle), live)
	}

	@Test
	fun `partition puts needs-attention live sessions first, then live by recency, ended sessions second`() {
		val attn = rec(state = "idle", lastEventAt = "2026-07-07T12:00:00+00:00")
		val recent = rec(state = "active", lastEventAt = "2026-07-07T13:00:00+00:00")
		val older = rec(state = "awaiting_human", lastEventAt = "2026-07-07T11:00:00+00:00")
		val garbage = rec(state = "idle", lastEventAt = "garbage", cwd = "C:\\Work\\Garbage")
		val endedNew = rec(state = "ended", lastEventAt = "2026-07-07T10:00:00+00:00", cwd = "C:\\Work\\A")
		val endedOld = rec(state = "lost", lastEventAt = "2026-07-07T09:00:00+00:00", cwd = "C:\\Work\\B")
		val endedGarbage = rec(state = "ended", lastEventAt = "garbage", cwd = "C:\\Work\\C")

		val sessions = mapOf(
			"s-recent" to recent,
			"s-older" to older,
			"s-attn" to attn,
			"s-garbage" to garbage,
			"s-ended-garbage" to endedGarbage,
			"s-ended-old" to endedOld,
			"s-ended-new" to endedNew,
		)

		val (live, ended) = partitionSessionBoard(sessions, acks = emptyMap())

		assertEquals(listOf(attn, recent, older, garbage), live)
		assertEquals(listOf(endedNew, endedOld, endedGarbage), ended)
	}

	@Test
	fun `partition honors acks - an acked idle session is not attention-first`() {
		val acked = rec(state = "idle", lastEventAt = "2026-07-07T12:00:00+00:00")
		val unacked = rec(state = "idle", lastEventAt = "2026-07-07T11:00:00+00:00")
		val sessions = mapOf("s-acked" to acked, "s-unacked" to unacked)
		val acks = mapOf("s-acked" to "2026-07-07T12:00:01Z")

		val (live, _) = partitionSessionBoard(sessions, acks)

		assertEquals(listOf(unacked, acked), live)
	}

	// --- sessionBadgeCount ---

	@Test
	fun `badge count includes a session awaiting approval`() {
		val sessions = mapOf(
			"s1" to rec(state = "active", awaitingApproval = true),
			"s2" to rec(state = "active"),
		)
		assertEquals(1, sessionBadgeCount(sessions, acks = emptyMap()))
	}

	@Test
	fun `badge count is the number of needs-attention sessions`() {
		val sessions = mapOf(
			"s1" to rec(state = "idle", lastEventAt = "2026-07-07T12:00:00+00:00"),
			"s2" to rec(state = "idle", lastEventAt = "2026-07-07T12:00:00+00:00"),
			"s3" to rec(state = "active", lastEventAt = "2026-07-07T12:00:00+00:00"),
		)
		val acks = mapOf("s2" to "2026-07-07T12:00:01Z")

		assertEquals(1, sessionBadgeCount(sessions, acks))
	}

	// --- conversationResumable ---

	private fun member(cliSessionId: String) = ConversationMember(cliSessionId = cliSessionId)

	@Test
	fun `conversation is resumable when a member's session is terminal`() {
		val members = listOf(member("a"), member("b"))
		val sessions = mapOf("a" to rec(state = "active"), "b" to rec(state = "ended", cwd = "C:\\Work\\X"))
		assertTrue(conversationResumable(members, sessions))
	}

	@Test
	fun `conversation is not resumable when no member's session is terminal`() {
		val members = listOf(member("a"), member("b"))
		val sessions = mapOf("a" to rec(state = "active"), "b" to rec(state = "idle"))
		assertFalse(conversationResumable(members, sessions))
	}

	@Test
	fun `conversation is not resumable when a member has no registry record`() {
		val members = listOf(member("missing"))
		val sessions = mapOf("a" to rec(state = "ended", cwd = "C:\\Work\\X"))
		assertFalse(conversationResumable(members, sessions))
	}

	@Test
	fun `model detail shows an observed label as is`() {
		val r = RegistrySession(cliSessionId = "s1", modelLabel = "Opus 5.5 · xhigh", modelSource = "observed")
		assertEquals("Opus 5.5 · xhigh", sessionModelDetail(r))
		assertFalse(modelChipIsSpawnPick(r))
	}

	@Test
	fun `model detail marks an unconfirmed spawn pick`() {
		val r = RegistrySession(cliSessionId = "s1", modelLabel = "Sonnet · medium", modelSource = "spawn")
		assertEquals("Sonnet · medium (spawn pick, not yet observed)", sessionModelDetail(r))
		assertTrue(modelChipIsSpawnPick(r))
	}

	@Test
	fun `model detail is a dash without a label, and the fields default to null`() {
		val r = RegistrySession()
		assertEquals(null, r.modelLabel)
		assertEquals(null, r.modelSource)
		assertEquals("-", sessionModelDetail(r))
		assertFalse(modelChipIsSpawnPick(r))
	}
}
