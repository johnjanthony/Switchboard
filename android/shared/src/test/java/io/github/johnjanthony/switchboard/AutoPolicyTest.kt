package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.WidgetQuota
import io.github.johnjanthony.switchboard.network.WidgetQuotaWindow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

class AutoPolicyTest {
	private val now = Instant.parse("2026-12-23T18:10:00Z").toEpochMilli()
	private val zone = ZoneOffset.UTC
	private val minute = 60_000L

	private fun part(next: String = """{"kind":"nothing","at":null,"window":null,"text":null}""", stopped: String = "null", on: String = """{"review":true,"send":false}""") =
		"""{"on":$on,"stopped":$stopped,"stopped_at":${if (stopped == "null") "null" else "77"},"limits":[{"window":"five_hour","needs":62,"cushion":0,"under":true},{"window":"seven_day","needs":null,"cushion":-5,"under":true}],"next":$next}"""

	private fun body(v: Int = 1, reviews: String = part(), triage: String = part(on = """{"triage":true,"replies":false}"""), pane: String = "true", errors: String = """{"settings":null,"cerebro":null}""", team: String = "null") =
		"""{"v":$v,"read_at":"2026-12-23T18:05:00.000Z","errors":$errors,"pane_open":$pane,"team":$team,"reviews":$reviews,"triage":$triage}"""

	private fun page(b: String = body()) = parseAutoPage(b)!!
	private fun text(kind: String, atMs: Long? = null, window: String? = null, text: String? = null, pane: Boolean? = true, readAt: String? = "2026-12-23T18:05:00.000Z") =
		autoNextText(AutoNext(kind, atMs, window, text), pane, readAt, now, zone)

	@Test fun `a full page is read`() {
		val got = page(body(team = """{"next":"Next available: Bo at 8:03pm","note":null,"error":null,"read_at":"x","rows":[{"name":"Bo","status":"held","tone":"warn","warn":true,"detail":["cerebro 7","5-hour 9% left"]}]}"""))
		assertEquals(true, got.paneOpen)
		assertEquals(mapOf("review" to true, "send" to false), got.reviews!!.on)
		assertEquals(listOf(AutoLimit("five_hour", 62, 0, true), AutoLimit("seven_day", null, -5, true)), got.reviews!!.limits)
		assertEquals(mapOf("triage" to true, "replies" to false), got.triage!!.on)
		assertEquals(TeamMate("Bo", "held", "warn", true, listOf("cerebro 7", "5-hour 9% left")), got.team!!.rows.single())
		assertEquals("Next available: Bo at 8:03pm", got.team!!.next)
	}

	@Test fun `anything it cannot read is null, and a page without its settings is not switched off`() {
		for (bad in listOf(null, "", "{", "[]", body(v = 2))) assertNull(bad, parseAutoPage(bad))
		val got = page(body(reviews = "null", triage = "null", pane = "null", errors = """{"settings":"locked","cerebro":null}"""))
		assertNull(got.reviews)
		assertNull(got.paneOpen)
		assertEquals("locked", got.settingsError)
	}

	@Test fun `next is a time only where a clock is waited for`() {
		assertEquals("Next: 6:20 PM at the earliest", text("quiet", now + 10 * minute))
		assertEquals("Held until 7:10 PM (5-hour limit)", text("floor", now + 60 * minute, "five_hour"))
		assertEquals("Held until Dec 25, 6:10 PM (7-day limit)", text("floor", now + 48 * 60 * minute, "seven_day"))
		assertEquals("Held: no reading yet", text("floor", null, "seven_day", "no reading yet"))
		assertEquals("Next: nothing waiting", text("nothing"))
		assertEquals("Off", text("off"))
		assertEquals("Stopped: a review failed", text("stopped", text = "a review failed"))
		for (kind in listOf("held", "blocked", "unknown")) assertEquals("why", text(kind, text = "why"))
	}

	@Test fun `what is ready waits for the pane's look, or for a pane`() {
		assertEquals("Next: at the pane's next look, within 5 minutes", text("ready"))
		assertEquals("Next: at the pane's next look, within 5 minutes", text("ready", pane = null))
		assertEquals("Next: once a pane is open", text("ready", pane = false))
	}

	@Test fun `a time that has passed since the page was read is not shown as coming`() {
		assertEquals("Next: at the pane's next look, within 5 minutes", text("quiet", now - minute))
		assertEquals("Next: once a pane is open", text("quiet", now - minute, pane = false))
		assertEquals("The limit freed at 6:09 PM. Pull down to see what is next.", text("floor", now - minute, "five_hour"))
	}

	@Test fun `the controls are off, with why, whenever a change could not be made or would be a guess`() {
		fun why(page: AutoPage? = page(), alive: Boolean = true, stale: Boolean = false, connected: Boolean = true) = autoBlocked(page, alive, stale, connected)
		assertNull(why())
		assertTrue(why(connected = false)!!.startsWith("You are offline"))
		assertTrue(why(stale = true)!!.contains("server is not answering"))
		assertTrue(why(alive = false)!!.contains("PR bridge on your PC is not running"))
		assertTrue(why(page = null)!!.contains("has not reported"))
		assertTrue(why(page(body(errors = """{"settings":"locked","cerebro":null}""", reviews = "null", triage = "null")))!!.contains("locked"))
		assertTrue(why(page(body(errors = """{"settings":null,"cerebro":"no floorEnd"}""", reviews = "null", triage = "null")))!!.contains("no floorEnd"))
	}

	@Test fun `only the switches that post to Bitbucket ask first, and only when turned on`() {
		assertNull(autoConfirm("review", true))
		assertNull(autoConfirm("triage", true))
		for (which in listOf("review", "send", "triage", "replies")) assertNull(autoConfirm(which, false))
		val send = autoConfirm("send", true)!!
		assertTrue(send.lines.any { it.contains("already finished stay unsent") })
		assertTrue(autoConfirm("replies", true)!!.lines.any { it.contains("under your name") })
	}

	@Test fun `the usage figures are the bar's, used and left, and say so with no reading`() {
		val quota = WidgetQuota(WidgetQuotaWindow(0.124, "2026-12-23T20:40:00.000Z"), WidgetQuotaWindow(0.08, "2026-12-29T19:00:00.000Z"), "2026-12-23T18:09:00Z")
		val (five, seven) = usageWindows(quota, now, zone)
		assertEquals(UsageWindow("5-hour", 12, 88, "50%", "8:40 PM"), five)
		assertEquals(UsageWindow("7-day", 8, 92, "14%", "Dec 29, 7:00 PM"), seven)
		assertEquals(listOf(UsageWindow("5-hour", null, null, null, null), UsageWindow("7-day", null, null, null, null)), usageWindows(null, now, zone))
	}

	@Test fun `a cushion moves by 5 and stops at 50 either way`() {
		assertEquals(5, stepCushion(0, up = true))
		assertEquals(-50, stepCushion(-48, up = false))
		assertEquals(50, stepCushion(50, up = true))
		assertEquals(listOf("+5", "0", "-5"), listOf(5, 0, -5).map(::cushionLabel))
	}

	@Test fun `what comes next is not said from a page of long ago`() {
		assertEquals("What comes next is not known since 5:50 PM.", text("ready", readAt = "2026-12-23T17:50:00.000Z"))
		assertEquals("Next: once a pane is open", text("ready", pane = false, readAt = "2026-12-23T17:56:00.000Z"))
		assertEquals("Off", text("off", readAt = "2026-12-23T17:50:00.000Z"))
	}

	@Test fun `a stop carries when it was made, for Resume to name`() {
		assertEquals(77L, page(body(reviews = part(stopped = "\"x\""))).reviews!!.stoppedAt)
		assertNull(page().reviews!!.stoppedAt)
	}

	@Test fun `a second round of taps shows, whatever became of the first`() {
		for (before in listOf(PrPress.Idle, PrPress.Sending, PrPress.Ended("done", "x"), PrPress.Ended("refused", "x"))) assertEquals(15, shownCushion(0, 15, before))
	}

	private class Sent(val scope: CoroutineScope, takes: Boolean = true) {
		val sent = mutableListOf<List<Any>>()
		val drafts = CushionDrafts(scope, 60) { place, set, window, cushion -> sent += listOf(place, set, window, cushion); takes }
	}

	@Test fun `taps in a row go out as one change, after the last`() = runBlocking {
		val s = Sent(CoroutineScope(Dispatchers.Default.limitedParallelism(1)))
		repeat(3) { s.drafts.tap("review", "five_hour", shown = 0, up = true) }
		s.drafts.tap("triage", "five_hour", shown = -5, up = false)
		val place = autoLimitPlace("review", "five_hour")
		assertEquals(15, s.drafts.values.value[place])
		assertTrue(s.sent.isEmpty())
		delay(400)
		assertEquals(setOf(listOf(place, "review", "five_hour", 15), listOf(autoLimitPlace("triage", "five_hour"), "triage", "five_hour", -10)), s.sent.toSet())
		assertEquals(15, s.drafts.values.value[place])
		s.drafts.settled(place)
		assertNull(s.drafts.values.value[place])
		s.scope.cancel()
	}

	@Test fun `taps that end where they began send nothing`() = runBlocking {
		val s = Sent(CoroutineScope(Dispatchers.Default.limitedParallelism(1)))
		s.drafts.tap("review", "five_hour", shown = 10, up = true)
		s.drafts.tap("review", "five_hour", shown = 10, up = false)
		delay(400)
		assertTrue(s.sent.isEmpty() && s.drafts.values.value.isEmpty())
		s.scope.cancel()
	}

	@Test fun `after a change nobody answered, the next tap starts from what the file holds`() = runBlocking {
		val s = Sent(CoroutineScope(Dispatchers.Default.limitedParallelism(1)))
		s.drafts.tap("review", "five_hour", shown = 0, up = true)
		delay(400)
		s.drafts.tap("review", "five_hour", shown = 0, up = false)
		assertEquals(-5, s.drafts.values.value[autoLimitPlace("review", "five_hour")])
		s.scope.cancel()
	}

	@Test fun `a change that could not be sent goes back`() = runBlocking {
		val s = Sent(CoroutineScope(Dispatchers.Default.limitedParallelism(1)), takes = false)
		s.drafts.tap("review", "seven_day", shown = 0, up = true)
		delay(400)
		assertEquals(1, s.sent.size)
		assertTrue(s.drafts.values.value.isEmpty())
		s.scope.cancel()
	}

	@Test fun `the cushion shown is the tapped one until its outcome is known`() {
		assertEquals(15, shownCushion(0, 15, PrPress.Idle))
		assertEquals(15, shownCushion(0, 15, PrPress.Sending))
		assertEquals(0, shownCushion(0, 15, PrPress.Unknown))
		assertEquals(0, shownCushion(0, null, PrPress.Idle))
		assertNotNull(page())
	}
}
