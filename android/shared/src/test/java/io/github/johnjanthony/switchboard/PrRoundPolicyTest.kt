package io.github.johnjanthony.switchboard

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PrRoundPolicyTest {
	private val comment = "```java\nif (a < b && \"x\") {}\n``` 🚀 café ".repeat(500)

	private fun json(over: JSONObject.() -> Unit = {}): String = JSONObject(
		"""{"v":1,"key":"DM-7","round":2,"rev":7,"phase":"triage-ready","updated_at":"2026-12-22T17:59:00Z","problem":null,
		"prs":[{"pr":"DM/rpdmx/7","title":"Fix the reader","source":"bugfix/DM-7","target":"next-gen","hold":true,"hold_struck":false,"stop":null,"ahead":[{"sha":"a1","subject":"earlier"}]}],
		"pushes":["bugfix/DM-7"],"failure":null,
		"questions":[{"id":"Q1","row":null,"text":"Also 10.1.3?","recommendation":"Yes.","answer":null},{"id":"Q2","row":"T1","text":"Which?","recommendation":null,"answer":"This."}],
		"rows":[{"id":"T1","rev":3,"pr":"DM/rpdmx/7","ask":"null check","reviewer":"alee","comment":null,"reasoning":"It can.","plan":"Check.","verdict":"fix","effective":"push-back",
			"overruled":true,"ruling_stale":true,"needs_verdict":false,"rulable":true,"gone":false,"defer":{"ticket":null,"project":"DM"},"queries":[{"id":"A1","text":"Why?","note":null}],"notes":["Seen."]}],
		"replies":[{"id":"B1","rev":4,"pr":"DM/rpdmx/7","rows":["T1"],"reply":"Fixed.","edit":"Fixed, thanks.","edit_stale":true,"tasks":[{"task":20215,"action":"resolve"}],"commits":[{"sha":"abc","subject":"Check"}],"tests":"12 pass"}],
		"resets":[{"id":"R1","pr":"DM/rpdmx/7","reviewer":"alee","reason":null,"struck":true}],"tickets":[{"id":"K1","action":"file","project":"DM","summary":"Later","key":null}],
		"top_comment":{"pr":"DM/rpdmx/7","text":"All answered."},"report":{"text":"Done.","why_not":["a task is open"]},
		"press":{"which":"approve","label":"APPROVED: 1 fix, pushes 1 branch","ok":true,"why":null,"pins":{"T1":3,"@plan":12},"covers_send":true},
		"auto_send_reasons":["a question is open"],"presses":"approved in chat","relay":{"id":"r1","line":"Not running.","yes":"Run it in the background","warn":true},"stuck":"stalled","handoff":null,
		"session":{"env":"WSL","name":"next-gen","running":true},"receiver":true}""",
	).apply(over).toString()

	private fun round(over: JSONObject.() -> Unit = {}): PrRound = parsePrRound(json(over))!!
	private fun session(running: Any?) = JSONObject().put("env", "WSL").put("name", "next-gen").put("running", running ?: JSONObject.NULL)

	@Test fun `a full round is read`() {
		val r = round { getJSONArray("rows").getJSONObject(0).put("comment", comment) }
		assertEquals(listOf("DM-7", 2, 7, "triage-ready"), listOf(r.key, r.round, r.rev, r.phase))
		assertEquals(PrRoundPr("DM/rpdmx/7", "Fix the reader", "bugfix/DM-7", "next-gen", hold = true, holdStruck = false, stop = null, ahead = listOf("earlier")), r.prs.single())
		assertEquals(listOf("Yes.", null), r.questions.map { it.recommendation })
		assertEquals(listOf("Q1"), r.openQuestions.map { it.id })
		val row = r.rows.single()
		assertEquals(comment, row.comment)
		assertEquals(listOf("fix", "push-back", true, true, "new in DM"), listOf(row.verdict, row.effective, row.overruled, row.rulable, row.defer))
		assertEquals(listOf(PrQuery("Why?", null)), row.queries)
		assertTrue(row.rulingStale)
		val reply = r.replies.single()
		assertEquals(listOf("Fixed.", "Fixed, thanks.", true, 4), listOf(reply.reply, reply.edit, reply.editStale, reply.rev))
		assertEquals(listOf("resolves a task", "Check", "12 pass"), listOf(reply.tasks.single(), reply.commits.single(), reply.tests))
		assertTrue(r.resets.single().struck)
		assertEquals("files a ticket in DM: Later", r.tickets.single())
		assertEquals(PrRelay("r1", "Not running.", "Run it in the background", true), r.relay)
		assertEquals(mapOf("T1" to 3, "@plan" to 12), r.press!!.pins)
	}

	@Test fun `the session's summary is read as written, and an older bridge sends none`() {
		assertEquals(comment, round { put("summary", comment) }.summary)
		assertNull(round().summary)
		assertNull(round { put("summary", JSONObject.NULL) }.summary)
	}

	@Test fun `anything it cannot read is null`() {
		for (bad in listOf(null, "", "{", "[]", json { put("v", 2) }, """{"v":1}""")) assertNull(bad?.take(20), parsePrRound(bad))
	}

	@Test fun `a round that could not be drawn says why and offers nothing`() {
		val r = round {
			put("problem", "locked"); put("press", JSONObject.NULL); put("session", JSONObject.NULL); put("relay", JSONObject.NULL); put("report", JSONObject.NULL); put("top_comment", JSONObject.NULL)
			for (list in listOf("prs", "rows", "questions", "replies", "resets", "tickets")) put(list, org.json.JSONArray())
		}
		assertEquals("locked", r.problem)
		assertNull(r.press)
	}

	@Test fun `the button names the press, and what it grants is said apart`() {
		val approve = round().press!!
		assertEquals("Approve" to "1 fix, pushes 1 branch", prPressName(approve) to prPressGrants(approve))
		val send = approve.copy(which = "send", label = "SEND: 2 replies")
		assertEquals("Send" to "2 replies", prPressName(send) to prPressGrants(send))
		val resolve = approve.copy(which = "resolve", label = "RESOLVE: merges x")
		assertEquals("Resolve" to "merges x", prPressName(resolve) to prPressGrants(resolve))
		assertEquals("Approve" to null, prPressName(approve.copy(label = null)) to prPressGrants(approve.copy(label = null)))
	}

	@Test fun `approve says what it grants, and that the replies go by themselves`() {
		assertEquals(
			PrConfirm("Approve DM-7's triage?", listOf("1 fix, pushes 1 branch", "Sends the replies by itself when they hold nothing this triage did not show."), "Approve", mayResume = false),
			prConfirm(round(), PrAction.APPROVE),
		)
		assertEquals(listOf("1 fix, pushes 1 branch"), prConfirm(round { getJSONObject("press").put("covers_send", false) }, PrAction.APPROVE).lines)
	}

	@Test fun `send, resolve, retry and drop each ask once`() {
		fun press(which: String, label: String) = round { getJSONObject("press").put("which", which).put("label", label).put("covers_send", false) }
		assertEquals(PrConfirm("Send DM-7's replies?", listOf("2 replies"), "Send", false), prConfirm(press("send", "SEND: 2 replies"), PrAction.SEND))
		assertEquals(
			PrConfirm("Resolve DM-7?", listOf("merges DM/rpdmx #7 into next-gen", "This cannot be undone from here."), "Resolve", false),
			prConfirm(press("resolve", "RESOLVE: merges DM/rpdmx #7 into next-gen"), PrAction.RESOLVE),
		)
		assertEquals(PrConfirm("Tell DM-7's session again?", emptyList(), "Retry", false), prConfirm(round(), PrAction.RETRY))
		assertEquals(PrConfirm("Drop this round?", listOf("What it has written so far is kept, and a new triage can start."), "Drop", false), prConfirm(round { put("session", session(false)) }, PrAction.DROP))
	}

	@Test fun `a closed session is said, and only then may be started`() {
		val closed = prConfirm(round { put("session", session(false)) }, PrAction.SEND)
		assertEquals("Its session is closed. This starts it in the background in WSL.", closed.lines.last())
		assertTrue(closed.mayResume)
		val unknown = prConfirm(round { put("session", session(null)); put("receiver", false) }, PrAction.SEND)
		assertEquals("No cerebro session is open in WSL, so this waits until one is.", unknown.lines.last())
		assertFalse(unknown.mayResume)
	}

	private val triage = PrTriage("DM-7", listOf("DM/rpdmx/7", "DM/client/9"), PrSession("WSL", "next-gen", true), receiver = true, offer = emptyList(), why = null, last = null)

	@Test fun `starting a triage names its pull requests and where it runs`() {
		assertEquals(PrConfirm("Start a triage of DM-7?", listOf("rpdmx #7", "client #9"), "Start", false), prTriageConfirm(triage, null))
		val closed = prTriageConfirm(triage.copy(target = triage.target!!.copy(env = "WIN", running = false)), null)
		assertEquals("Its session is closed. This starts it in the background on Windows.", closed.lines.last())
		assertTrue(closed.mayResume)
		val fresh = prTriageConfirm(triage.copy(target = null, offer = listOf("WIN", "WSL")), "WIN")
		assertEquals("Starts a new session in the background on Windows.", fresh.lines.last())
	}

	@Test fun `a press carries the round and pins it was drawn with`() {
		val r = round()
		val (action, args) = prPressCommand(r, PrAction.APPROVE, mayResume = true)
		assertEquals("approve", action)
		assertEquals(listOf("DM-7", 2, true, true), listOf(args.get("key"), args.get("round"), args.get("covers_send"), args.get("may_resume")))
		assertEquals(3, args.getJSONObject("pins").getInt("T1"))
		assertEquals(12, args.getJSONObject("pins").getInt("@plan"))
		val (_, drop) = prPressCommand(r, PrAction.DROP, false)
		assertEquals(listOf(2, 7), listOf(drop.get("round"), drop.get("rev")))
		assertEquals(7, prPressCommand(r, PrAction.RETRY, false).second.get("rev"))
	}

	@Test fun `starting a triage carries the environment only for a new session`() {
		val args = prTriageArgs(triage, null, mayResume = false)
		assertEquals(listOf("DM/rpdmx/7", "DM/client/9"), List(2) { args.getJSONArray("prs").getString(it) })
		assertTrue(args.isNull("env"))
		assertEquals("WSL", prTriageArgs(triage.copy(target = null, offer = listOf("WSL")), "WSL", false).get("env"))
	}

	@Test fun `what became of a press`() {
		assertEquals(PrPress.Idle, prPressState(null, 0, "triage-ready"))
		val sent = PrSent("approve", 1_000, "triage-ready", null)
		assertEquals(PrPress.Sending, prPressState(sent, 90_999, "triage-ready"))
		assertEquals(PrPress.Unknown, prPressState(sent, 91_000, "triage-ready"))
		assertEquals(PrPress.Ended("done", "Approved."), prPressState(sent.copy(result = PrResult("done", "Approved.")), 500_000, "approved"))
	}

	@Test fun `no answer is no longer said once the round has visibly moved on`() =
		assertEquals(PrPress.Idle, prPressState(PrSent("approve", 1_000, "triage-ready", null), 91_000, "approved"))

	@Test fun `a new press clears what is settled on its round, and nothing else`() {
		fun sent(state: String?) = PrSent("x", 1, null, state?.let { PrResult(it, "") })
		val before = mapOf("DM-7#1:press" to sent("failed"), "DM-7#1:T1" to sent(null), "DM-7#2:press" to sent("failed"), "DM-70#1:press" to sent("refused"), "DM-7:triage" to sent("failed"))
		val now = sent(null)
		val after = prSentAfter(before, "DM-7#1:state", now)
		assertEquals(setOf("DM-7#1:T1", "DM-7#2:press", "DM-70#1:press", "DM-7:triage", "DM-7#1:state"), after.keys)
		assertEquals(now, after["DM-7#1:state"])
		assertEquals(now, prSentAfter(before, "DM-7:triage", now)["DM-7:triage"])
	}

	@Test fun `the screen that opened last keeps the round, whichever goes away first`() {
		val watch = PrRoundWatch()
		val old = Any()
		val new = Any()
		assertTrue(watch.claim(old, "DM-7"))
		assertFalse("the same round is already listened to", watch.claim(new, "DM-7"))
		assertFalse("the old screen no longer owns it", watch.release(old))
		assertEquals("DM-7", watch.key)
		assertTrue(watch.claim(old, "DM-8"))
		assertFalse(watch.release(new))
		assertTrue(watch.release(old))
		assertNull(watch.key)
	}

	@Test fun `a round that cannot be read for a moment keeps what was on screen, with the reason`() {
		val unread = round { put("problem", "locked"); put("rows", org.json.JSONArray()) }
		val kept = prKeepReadable(round(), unread)
		assertEquals(listOf("locked", 1), listOf(kept.problem, kept.rows.size))
		assertEquals(0, prKeepReadable(null, unread).rows.size)
		assertEquals("another round is not this one", 0, prKeepReadable(round { put("round", 1) }, unread).rows.size)
		assertNull(prKeepReadable(kept, round()).problem)
	}

	@Test fun `the phase and the verdicts are worded`() {
		assertEquals(listOf("triage ready", "fixing", "in chat"), listOf("triage-ready", "fixing", "chat").map(::prPhaseWords))
		assertEquals(listOf("push back", "no reply", "fix"), listOf("push-back", "no-reply", "fix").map(::prVerdictWords))
	}

	@Test fun `a round that is gone is only to be read`() {
		val r = round { getJSONArray("rows").getJSONObject(0).put("rulable", true) }
		assertTrue(r.takesAnswers)
		val gone = r.toReadOnly()
		assertEquals(listOf(null, null, null, null), listOf(gone.press, gone.stuck, gone.relay?.yes, gone.rows.find { it.rulable }))
		assertFalse(gone.takesAnswers)
		assertEquals(r.rows.single().comment, gone.rows.single().comment)
		assertFalse(round { put("phase", "sent") }.takesAnswers)
		assertTrue(round { put("phase", "failed") }.takesAnswers)
	}

	@Test fun `what a round still has to push or hold is said only until its replies are sent`() {
		for (phase in listOf("triage-ready", "fixing", "replies-ready", "failed")) assertTrue(phase, round { put("phase", phase) }.beforeSent)
		for (phase in listOf("sent", "resolving", "resolved", "dropped")) assertFalse(phase, round { put("phase", phase) }.beforeSent)
	}

	@Test fun `a round's node holds no dot`() = assertEquals("DM-my,repo-7", prRoundNode("DM-my.repo-7"))

	@Test fun `a push names its round or the lists`() {
		assertEquals("DM-7", prTargetRound("round:DM-7"))
		for (other in listOf("list", "round:", null)) assertNull(prTargetRound(other))
	}
}
