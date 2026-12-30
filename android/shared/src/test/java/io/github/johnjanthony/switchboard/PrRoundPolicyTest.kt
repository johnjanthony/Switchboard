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
		"""{"v":2,"key":"DM-7","round":2,"rev":7,"phase":"triage-ready","phase_words":"triage ready","updated_at":"2026-12-22T17:59:00Z","problem":null,
		"title":["triage ready","1 row","1 question"],
		"lines":[{"text":"Your move: check each verdict.","warn":false,"dim":false,"cut":false},{"text":"Failed at push: rejected","warn":true,"dim":false,"cut":true},{"text":"You can leave.","warn":false,"dim":true,"cut":false}],
		"way":{"retry":true,"drop":true,"end_handoff":false},
		"next":{"busy":null,"triage":{"key":"DM-7","prs":["DM/rpdmx/7"],"target":{"env":"WSL","name":"next-gen","running":true},"receiver":true,"offer":[],"why":null,"last":null}},
		"ticket_url":"https://tickets.example/browse/DM-7","also":["client #9"],"earlier_count":1,"earlier":null,
		"prs":[{"pr":"DM/rpdmx/7","title":"Fix the reader","source":"bugfix/DM-7","target":"next-gen","hold":true,"hold_struck":false,"stop":"stopped: conflicts","stop_warn":true,"details":["pushes bugfix/DM-7"],"ahead":[{"sha":"a1","subject":"earlier"}]}],
		"pushes":["bugfix/DM-7"],
		"questions":[{"id":"Q1","row":null,"text":"Also 10.1.3?","recommendation":"Yes.","answer":null},{"id":"Q2","row":"T1","text":"Which?","recommendation":null,"answer":"This."}],
		"rows":[{"id":"T1","rev":3,"pr":"DM/rpdmx/7","ask":"null check","reviewer":"alee","comment":null,"reasoning":"It can.","plan":"Check.","verdict":"fix","effective":"push-back",
			"overruled":true,"ruling_stale":true,"needs_verdict":false,"rulable":true,"gone":false,"defer":{"ticket":null,"project":"DM"},"queries":[{"id":"A1","text":"Why?","note":null},{"id":"A2","text":"Sure?","note":"Yes."}],"notes":["Seen."],
			"said":["your ruling","also T3"],"kind":"task","location":{"text":"Reader.java:12","url":"https://pulls.example/7/overview?commentId=20215"},"reasoning_title":"Why it is right"}],
		"replies":[{"id":"B1","rev":4,"pr":"DM/rpdmx/7","rows":["T1"],"reply":"Fixed.","edit":"Fixed, thanks.","edit_stale":true,"whose":"stale","facts":["resolves a task","tests: 12 pass"],"led":true}],
		"resets":[{"id":"R1","pr":"DM/rpdmx/7","reviewer":"alee","reason":null,"struck":true,"line":"alee on rpdmx #7 (kept)"}],
		"tickets":[{"id":"K1","action":"file","project":"DM","summary":"Later","key":null,"line":"files a ticket in DM: Later"}],
		"top_comment":{"id":"@top-comment","rev":5,"pr":"DM/rpdmx/7","text":"All answered, thanks.","own":"All answered.","whose":"current"},"report":{"text":"Done.","why_not":["a task is open"]},
		"press":{"which":"approve","label":"APPROVED: 1 fix, pushes 1 branch","ok":true,"why":null,"pins":{"T1":3,"@plan":12},"covers_send":true,
			"under":[{"text":"1 fix, pushes 1 branch","warn":false},{"text":"answer 1 question first","warn":true}]},
		"presses":"approved in chat","relay":{"id":"r1","line":"Not running.","yes":"Run it in the background","no":true,"warn":true},
		"session":{"env":"WSL","name":"next-gen","running":true,"id":"owner-1"},"receiver":true}""",
	).apply(over).toString()

	private fun round(over: JSONObject.() -> Unit = {}): PrRound = parsePrRound(json(over))!!
	private val past = """{"round":1,"label":"Round 1 · responded","presses":"approved in chat","summary":"Two points.","problem":null,"prs":[{"pr":"DM/rpdmx/7","details":["held"]}],
		"rows":[{"id":"T9","rev":1,"pr":"DM/rpdmx/7","ask":"rename","verdict":"fix","effective":"fix","rulable":true,"said":["reply"],"kind":"comment"}],
		"replies":[{"id":"B9","rev":1,"pr":"DM/rpdmx/7","rows":["T9"],"reply":"Renamed.","whose":"none","facts":["commit a1"],"led":true}],"resets":[{"id":"R9","pr":"DM/rpdmx/7","reviewer":"alee","struck":false,"line":"alee on rpdmx #7"}],
		"tickets":[{"id":"K9","line":"labels DM-8"}],"top_comment":{"id":"@top-comment","rev":0,"pr":"DM/rpdmx/7","text":"Hi.","own":"Hi.","whose":"none"},"report":{"text":"Posted.","why_not":[]}}"""
	private fun session(running: Any?) = JSONObject().put("env", "WSL").put("name", "next-gen").put("running", running ?: JSONObject.NULL)

	@Test fun `a full round is read`() {
		val r = round { getJSONArray("rows").getJSONObject(0).put("comment", comment).put("needs_verdict", true).put("gone", true) }
		assertEquals(listOf("DM-7", 2, 7, "triage-ready"), listOf(r.key, r.round, r.rev, r.phase))
		assertEquals(PrRoundPr("DM/rpdmx/7", "Fix the reader", "bugfix/DM-7", "next-gen", hold = true, holdStruck = false, stop = "stopped: conflicts", stopWarn = true, details = listOf("pushes bugfix/DM-7"), ahead = listOf("earlier")), r.prs.single())
		assertEquals("triage ready", r.phaseWords)
		assertEquals(listOf("triage ready", "1 row", "1 question"), r.title)
		assertEquals(listOf(PrSaid("Your move: check each verdict.", warn = false), PrSaid("Failed at push: rejected", warn = true, cut = true), PrSaid("You can leave.", warn = false, dim = true)), r.lines)
		assertEquals(PrWay(retry = true, drop = true, endHandoff = false), r.way)
		assertTrue(r.ticketUrl, r.ticketUrl!!.endsWith("/browse/DM-7"))
		assertEquals(listOf(listOf("client #9"), 1, null), listOf(r.also, r.earlierCount, r.earlier))
		assertEquals(listOf(PrQuestion("Q1", null, "Also 10.1.3?", "Yes.", null), PrQuestion("Q2", "T1", "Which?", null, "This.")), r.questions)
		assertEquals(listOf("Q1"), r.openQuestions.map { it.id })
		val link = r.rows.single().location!!.url!!
		assertTrue(link, link.endsWith("/overview?commentId=20215"))
		assertEquals(
			PrRow(
				"T1", 3, "DM/rpdmx/7", "null check", "alee", comment, "It can.", "Check.", "push-back", rulingStale = true, needsVerdict = true, rulable = true,
				gone = true, queries = listOf(PrQuery("Why?", null), PrQuery("Sure?", "Yes.")), notes = listOf("Seen."), said = listOf("your ruling", "also T3"), kind = "task",
				location = PrLocation("Reader.java:12", link), reasoningTitle = "Why it is right",
			),
			r.rows.single(),
		)
		assertEquals(
			PrReply("B1", 4, "DM/rpdmx/7", listOf("T1"), "Fixed.", "Fixed, thanks.", editStale = true, whose = "stale", facts = listOf("resolves a task", "tests: 12 pass"), led = true),
			r.replies.single(),
		)
		assertEquals(PrReset("R1", struck = true, line = "alee on rpdmx #7 (kept)"), r.resets.single())
		assertEquals("files a ticket in DM: Later", r.tickets.single())
		assertEquals(PrTopComment("@top-comment", 5, "DM/rpdmx/7", "All answered, thanks.", "All answered.", "current"), r.topComment)
		assertEquals("Done." to listOf("a task is open"), r.report to r.whyNot)
		assertEquals(PrRelay("r1", "Not running.", "Run it in the background", no = true, warn = true), r.relay)
		assertEquals(
			PrRoundPress(
				"approve", "APPROVED: 1 fix, pushes 1 branch", ok = true, pins = mapOf("T1" to 3, "@plan" to 12), coversSend = true,
				under = listOf(PrSaid("1 fix, pushes 1 branch", warn = false), PrSaid("answer 1 question first", warn = true)),
			),
			r.press,
		)
		assertEquals(PrSession("WSL", "next-gen", true, "owner-1"), r.session)
	}

	@Test fun `the session's summary is read as written, and an older bridge sends none`() {
		assertEquals(comment, round { put("summary", comment) }.summary)
		assertNull(round().summary)
		assertNull(round { put("summary", JSONObject.NULL) }.summary)
	}

	@Test fun `anything it cannot read is null`() {
		for (bad in listOf(null, "", "{", "[]", """{"v":2}""")) assertNull(bad?.take(20), parsePrRound(bad))
	}

	@Test fun `a round of another version is not read`() {
		for (v in listOf(1, 3)) assertNull("v $v", parsePrRound(json { put("v", v) }))
		assertNull(parsePrRound(json { remove("v") }))
	}

	@Test fun `a round without its optional parts is still read`() {
		val parts = mapOf<String, (PrRound) -> Any?>(
			"way" to { it.way }, "next" to { it.next }, "top_comment" to { it.topComment }, "earlier" to { it.earlier }, "ticket_url" to { it.ticketUrl },
			"press" to { it.press }, "relay" to { it.relay }, "session" to { it.session }, "report" to { it.report }, "presses" to { it.presses },
		)
		for ((name, member) in parts) {
			assertNull("$name null", member(round { put(name, JSONObject.NULL) }))
			assertNull("$name absent", member(round { remove(name) }))
		}
		val lists = mapOf<String, (PrRound) -> List<Any>>(
			"title" to { it.title }, "lines" to { it.lines }, "also" to { it.also }, "prs" to { it.prs }, "pushes" to { it.pushes }, "questions" to { it.questions },
			"rows" to { it.rows }, "replies" to { it.replies }, "resets" to { it.resets }, "tickets" to { it.tickets },
		)
		for ((name, member) in lists) {
			assertEquals("$name null", emptyList<Any>(), member(round { put(name, JSONObject.NULL) }))
			assertEquals("$name absent", emptyList<Any>(), member(round { remove(name) }))
		}
		for (gone in listOf<JSONObject.() -> Unit>({ put("location", JSONObject.NULL) }, { remove("location") })) {
			assertNull(round { getJSONArray("rows").getJSONObject(0).gone() }.rows.single().location)
		}
		assertNull(round { getJSONArray("rows").getJSONObject(0).getJSONObject("location").put("url", JSONObject.NULL) }.rows.single().location!!.url)
		assertEquals("the phase stands in for its words", "triage-ready", round { remove("phase_words") }.phaseWords)
		assertEquals(0, round { remove("earlier_count") }.earlierCount)
	}

	@Test fun `a round whose items hold only their ids is still read`() {
		val r = parsePrRound(
			"""{"v":2,"key":"DM-7","round":2,"rev":7,"phase":"sent","prs":[{"pr":"DM/rpdmx/7"}],"questions":[{"id":"Q1"}],"rows":[{"id":"T1"}],"replies":[{"id":"B1"}],
			"resets":[{"id":"R1"}],"tickets":[{"id":"K1"}],"top_comment":{},"press":{"which":"send"},"relay":{},"lines":[{}],"way":{},"next":{},"earlier":[{"round":1}]}""",
		)!!
		assertEquals(listOf("T1", "comment", "Reasoning", emptyList<String>()), r.rows.single().let { listOf(it.id, it.kind, it.reasoningTitle, it.said) })
		assertEquals(listOf("B1", "none", emptyList<String>(), false), r.replies.single().let { listOf(it.id, it.whose, it.facts, it.led) })
		assertEquals(PrWay(retry = false, drop = false, endHandoff = false), r.way)
		assertEquals(PrNext(starting = false, busy = null, triage = null), r.next)
		assertEquals("@top-comment" to "none", r.topComment!!.let { it.id to it.whose })
		assertNull("a press that cannot be held to what was on screen is not offered", r.press)
		assertFalse(r.relay!!.no)
		assertEquals("Round 1", r.earlier!!.single().label)
	}

	@Test fun `a session or a triage that cannot be named is left out, and the round stays`() {
		assertNull(round { getJSONObject("session").remove("env") }.session)
		val unnamed = round { getJSONObject("next").getJSONObject("triage").remove("key") }.next!!
		assertEquals(PrNext(starting = false, busy = null, triage = null), unnamed)
		assertNull("its session is there, so it is not one to start anew", round { getJSONObject("next").getJSONObject("triage").getJSONObject("target").remove("env") }.next!!.triage)
	}

	@Test fun `the next triage is read in its three states`() {
		assertEquals(PrNext(starting = true, busy = null, triage = null), round { put("next", "starting") }.next)
		val offered = round().next!!
		assertEquals(false to null, offered.starting to offered.busy)
		assertEquals(PrTriage("DM-7", listOf("DM/rpdmx/7"), PrSession("WSL", "next-gen", true), receiver = true, offer = emptyList(), why = null, last = null), offered.triage)
		val waiting = JSONObject().put("busy", "alee is still at it").put("triage", JSONObject.NULL)
		assertEquals(PrNext(starting = false, busy = "alee is still at it", triage = null), round { put("next", waiting) }.next)
		assertNull("a state it does not know", round { put("next", "later") }.next)
	}

	@Test fun `an earlier round is read, and one that could not be is said`() {
		val unread = """{"round":0,"label":"Round 0","presses":null,"summary":null,"problem":"locked","prs":[],"rows":[],"replies":[],"resets":[],"tickets":[],"top_comment":null,"report":null}"""
		val (first, second) = round { put("earlier", org.json.JSONArray("[$past,$unread]")) }.earlier!!
		assertEquals(listOf(1, "Round 1 · responded", "approved in chat", "Two points.", null, "Posted."), listOf(first.round, first.label, first.presses, first.summary, first.problem, first.report))
		assertEquals(listOf(listOf("held"), listOf("reply"), false), listOf(first.prs.single().details, first.rows.single().said, first.rows.single().rulable))
		assertEquals(listOf("Renamed.", listOf("commit a1"), "alee on rpdmx #7", "labels DM-8", "Hi."), listOf(first.replies.single().reply, first.replies.single().facts, first.resets.single().line, first.tickets.single(), first.topComment?.text))
		assertEquals(listOf(0, "locked", 0, null, null), listOf(second.round, second.problem, second.rows.size, second.topComment, second.report))
	}

	@Test fun `a round that could not be drawn says why and offers nothing`() {
		val r = round {
			put("problem", "locked"); put("press", JSONObject.NULL); put("session", JSONObject.NULL); put("relay", JSONObject.NULL); put("report", JSONObject.NULL); put("top_comment", JSONObject.NULL)
			put("way", JSONObject.NULL); put("next", JSONObject.NULL)
			for (list in listOf("title", "lines", "prs", "rows", "questions", "replies", "resets", "tickets")) put(list, org.json.JSONArray())
		}
		assertEquals("locked", r.problem)
		assertEquals(listOf(null, null, null), listOf(r.press, r.way, r.next))
		assertEquals("no line of its own either", 0, r.title.size + r.lines.size)
	}

	@Test fun `the presses are named as the pane names them`() {
		val press = round().press!!
		assertEquals(listOf("Approve", "Respond", "Merge & Resolve"), listOf("approve", "send", "resolve").map { prPressName(press.copy(which = it)) })
	}

	@Test fun `a press this app does not know can do nothing`() {
		val press = round().press!!
		assertEquals(listOf(PrAction.APPROVE, PrAction.SEND, PrAction.RESOLVE), listOf("approve", "send", "resolve").map { prPressAction(press.copy(which = it)) })
		for (other in listOf("merge", "drop", "")) assertNull(other, prPressAction(press.copy(which = other)))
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
		assertEquals(PrConfirm("Respond on DM-7?", listOf("2 replies"), "Respond", false), prConfirm(press("send", "SEND: 2 replies"), PrAction.SEND))
		assertEquals(
			PrConfirm("Merge and resolve DM-7?", listOf("merges DM/rpdmx #7 into next-gen", "This cannot be undone from here."), "Merge & Resolve", false),
			prConfirm(press("resolve", "RESOLVE: merges DM/rpdmx #7 into next-gen"), PrAction.RESOLVE),
		)
		assertEquals(PrConfirm("Tell DM-7's session again?", emptyList(), "Retry", false), prConfirm(round(), PrAction.RETRY))
		assertEquals(PrConfirm("Drop this round?", listOf("What it has written so far is kept, and a new triage can start."), "Drop", false), prConfirm(round { put("session", session(false)) }, PrAction.DROP))
	}

	@Test fun `decline and end handoff each ask once, and neither starts a session`() {
		val closed = round { put("session", session(false)) }
		assertEquals(PrConfirm("Withdraw this press?", listOf("Nothing is sent to the session. What you pressed stays recorded."), "Don't send", mayResume = false), prConfirm(closed, PrAction.DECLINE))
		assertEquals(PrConfirm("End the handoff of DM-7?", listOf("A new triage can then start from the list."), "End it", mayResume = false), prConfirm(closed, PrAction.END_HANDOFF))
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

	private fun members(o: JSONObject) = o.keys().asSequence().associateWith(o::get)

	@Test fun `a declined press names its request, and an ended handoff its round`() {
		val (decline, declined) = prPressCommand(round(), PrAction.DECLINE, mayResume = false)
		assertEquals("decline", decline)
		assertEquals(mapOf("key" to "DM-7", "request_id" to "r1"), members(declined))
		val (end, ended) = prPressCommand(round(), PrAction.END_HANDOFF, mayResume = false)
		assertEquals("end_handoff", end)
		assertEquals(mapOf("key" to "DM-7", "round" to 2), members(ended))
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

	@Test fun `the verdicts are worded`() =
		assertEquals(listOf("push back", "no reply", "fix", "ask reviewer"), listOf("push-back", "no-reply", "fix", "ask").map(::prVerdictWords))

	@Test fun `a round that is gone offers nothing`() {
		val r = round { put("phase", "replies-ready"); put("way", JSONObject().put("retry", true).put("drop", true).put("end_handoff", true)) }
		assertEquals(PrWay(retry = true, drop = true, endHandoff = true), r.way)
		assertTrue(r.takesAnswers)
		assertTrue(r.editable)
		assertTrue(r.rows.single().rulable)
		val gone = r.toReadOnly()
		assertEquals(listOf(null, null, null, null), listOf(gone.press, gone.way, gone.next, gone.relay))
		assertEquals("earlier rounds that were not read cannot be asked for", 0, gone.earlierCount)
		assertEquals("those that were read stay", 1, round { put("earlier_count", 3); put("earlier", org.json.JSONArray("[$past]")) }.toReadOnly().earlierCount)
		assertFalse(gone.rows.any { it.rulable })
		assertFalse(gone.takesAnswers)
		assertFalse(gone.editable)
		assertEquals("it no longer says what it waits for", "over" to listOf("over"), gone.phaseWords to gone.title)
		assertTrue(r.lines.isNotEmpty())
		assertEquals("nor whose move it is", emptyList<PrSaid>(), gone.lines)
		assertEquals(r.rows.single().comment, gone.rows.single().comment)
		assertFalse(round { put("phase", "sent") }.takesAnswers)
		assertTrue(round { put("phase", "failed") }.takesAnswers)
	}

	@Test fun `replies are edited only while they wait to be sent`() {
		for (phase in listOf("triage-ready", "approved", "fixing", "sending", "sent", "failed", "over")) assertFalse(phase, round { put("phase", phase) }.editable)
		assertTrue(round { put("phase", "replies-ready") }.editable)
	}

	@Test fun `a round is over once its replies are sent, it ended or it went`() {
		for (phase in listOf("sent", "resolved", "done", "dropped")) assertTrue(phase, round { put("phase", phase) }.over)
		for (phase in listOf("requested", "triaging", "triage-ready", "approved", "fixing", "replies-ready", "sending", "resolving", "failed")) assertFalse(phase, round { put("phase", phase) }.over)
		assertTrue(round().toReadOnly().over)
	}

	@Test fun `a row without a ruling stands at the session's verdict`() =
		assertEquals("fix", round { getJSONArray("rows").getJSONObject(0).remove("effective") }.rows.single().effective)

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
