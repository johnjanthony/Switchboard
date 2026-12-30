package io.github.johnjanthony.switchboard

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

class PrInboxPolicyTest {
	private val now = Instant.parse("2026-12-22T18:10:00Z").toEpochMilli()
	private val zone = ZoneOffset.UTC

	private fun body(
		v: Int = 1, mine: String = "[]", asked: String = "[]", bot: String = "[]", errors: String = "{}",
		readAt: String = """{"mine":"2026-12-22T18:05:00.000Z","bot":"2026-12-22T17:00:00.000Z"}""", hidden: String = "{}", all: String = "{}",
	) = """{"v":$v,"cerebro":{"commit":"abc"},"read_at":$readAt,"errors":$errors,
		"lists":{"mine":$mine,"asked":$asked,"bot":$bot},"hidden":$hidden,"all":$all,"waiting":1}"""

	private val item = """{"kind":"ticket","key":"DM-7","status":"triage ready · 2 PRs","tone":null,"yours":true,"round_key":"DM-7","prs":[
		{"project":"DM","repo":"rpdmx","id":712,"title":"Fix \"a\" <b> & 🚀 café","author":null,"verdict":"approved","status":"Ann commented","tone":"warn","at":1798000000000},
		{"project":"DM","repo":"client","id":9,"title":"t","author":"Bo","verdict":null,"status":"","tone":null,"at":null}]}"""

	private fun notice(inbox: PrInbox?, alive: Boolean = true, serverStale: Boolean = false, at: Long = now) =
		prInboxNotice(inbox, alive, serverStale, at, zone)

	@Test fun `a full body is read, text unchanged`() {
		val inbox = parsePrInbox(body(mine = "[$item]", hidden = """{"mine":2}"""))!!
		val got = inbox.mine.items!!.single()
		assertEquals("ticket", got.kind)
		assertEquals("DM-7", got.key)
		assertTrue(got.yours)
		assertNull(got.tone)
		assertEquals("Fix \"a\" <b> & 🚀 café", got.prs[0].title)
		assertEquals(PrLine("DM", "rpdmx", 712, got.prs[0].title, null, "approved", "Ann commented", "warn", 1798000000000L), got.prs[0])
		assertEquals(PrLine("DM", "client", 9, "t", "Bo", null, "", null, null), got.prs[1])
		assertEquals(2, inbox.mine.hidden)
	}

	@Test fun `anything it cannot read is null`() {
		for (bad in listOf(null, "", "{", "[]", body(v = 2), """{"v":1}""")) assertNull(bad, parsePrInbox(bad))
	}

	@Test fun `a list that was not read is told from an empty one`() {
		val inbox = parsePrInbox(body(bot = "null"))!!
		assertNull(inbox.bot.items)
		assertEquals(emptyList<PrItem>(), inbox.asked.items)
	}

	@Test fun `fresh lists carry no notice`() = assertNull(notice(parsePrInbox(body())))

	@Test fun `nothing published yet`() =
		assertEquals("No lists yet. The PR bridge on your PC has not reported.", notice(null))

	@Test fun `the server's silence is said before the bridge's`() {
		val inbox = parsePrInbox(body())
		assertEquals("The Switchboard server is not answering. These lists are from 6:05 PM.", notice(inbox, alive = false, serverStale = true))
		assertEquals("The PR bridge on your PC is not running. These lists are from 6:05 PM.", notice(inbox, alive = false))
	}

	@Test fun `code that could not be read is said with why`() = assertEquals(
		"cerebro's code could not be read, so these lists are from 6:05 PM: cerebro no longer has rowRounds",
		notice(parsePrInbox(body(errors = """{"cerebro":"cerebro no longer has rowRounds"}"""))),
	)

	@Test fun `old lists say when they are from, with the date once it is another day`() {
		val inbox = parsePrInbox(body())
		assertNull(notice(inbox, at = now + 9 * 60_000L))
		assertEquals("These lists are from 6:05 PM.", notice(inbox, at = now + 11 * 60_000L))
		assertEquals("These lists are from Dec 22, 6:05 PM.", notice(inbox, at = now + 12 * 3_600_000L))
	}

	@Test fun `a notice with no time to give leaves it out`() {
		val inbox = parsePrInbox(body(readAt = """{"mine":null,"bot":null}"""))
		assertEquals("The PR bridge on your PC is not running.", notice(inbox, alive = false))
		assertNull(notice(inbox))
	}

	@Test fun `a list says why it was not read, and since when`() {
		val failed = parsePrInbox(body(asked = "null", errors = """{"mine":"VPN down","bot":"no login"}"""))!!
		assertEquals(listOf("Not read since 6:05 PM: VPN down"), prSectionNotes(failed.mine, false, now, zone))
		assertEquals(listOf("Not read since 5:00 PM: no login"), prSectionNotes(failed.bot, false, now, zone))
		assertEquals(listOf("Not read: VPN down"), prSectionNotes(failed.asked, false, now, zone))
	}

	@Test fun `a list offers its hidden rows, and showing them swaps the rows`() {
		val inbox = parsePrInbox(body(mine = "[]", hidden = """{"mine":2}""", all = """{"mine":[$item],"asked":null}"""))!!
		assertEquals("Show 2 hidden", prHiddenLabel(inbox.mine, showHidden = false))
		assertEquals("Hide 2", prHiddenLabel(inbox.mine, showHidden = true))
		assertEquals(emptyList<PrItem>(), inbox.mine.shown(showHidden = false))
		assertEquals("DM-7", inbox.mine.shown(showHidden = true)!!.single().key)
	}

	@Test fun `with nothing hidden there is nothing to show`() {
		val inbox = parsePrInbox(body(mine = "[$item]"))!!
		assertNull(prHiddenLabel(inbox.mine, showHidden = false))
		assertEquals(inbox.mine.items, inbox.mine.shown(showHidden = true))
	}

	@Test fun `a snapshot from before the hidden rows were sent offers none`() {
		val inbox = parsePrInbox(body(mine = "[$item]", hidden = """{"mine":2}"""))!!
		assertNull(prHiddenLabel(inbox.mine, showHidden = false))
	}

	@Test fun `an empty list is said only while nothing is drawn, and hidden rows are not described`() {
		val inbox = parsePrInbox(body(hidden = """{"mine":1}""", all = """{"mine":[$item]}"""))!!
		assertEquals(listOf("Nothing here."), prSectionNotes(inbox.mine, false, now, zone))
		assertEquals(emptyList<String>(), prSectionNotes(inbox.mine, true, now, zone))
	}

	@Test fun `what is missing from a list is said where it shows`() {
		val inbox = parsePrInbox(body(mine = "[$item]", errors = """{"jira":"token expired","rounds":"locked"}"""))!!
		assertEquals(listOf("Rounds are as last read: locked"), prSectionNotes(inbox.mine, false, now, zone))
		assertEquals(listOf("Nothing here.", "Jira was not read, so tickets may be split: token expired"), prSectionNotes(inbox.asked, false, now, zone))
	}

	@Test fun `ages are short`() {
		fun age(minutes: Long) = prAge(now - minutes * 60_000L, now)
		assertEquals(listOf("now", "25m", "2h", "3d"), listOf(age(0), age(25), age(125), age(3 * 1440 + 5)))
		assertEquals("", prAge(null, now))
	}

	@Test fun `a line says whether its round opens, and what starting a triage takes`() {
		val triage = """{"key":"DM-7","prs":["DM/rpdmx/7"],"target":{"env":"WSL","name":"x","running":null},"receiver":false,"offer":[],"why":null,"last":"No checkout there."}"""
		val lines = parsePrInbox(body(mine = "[${item.replace("\"round_key\"", "\"round_open\":true,\"triage\":$triage,\"round_key\"")},$item]"))!!.mine.items!!
		assertTrue(lines[0].roundOpen)
		assertEquals(PrTriage("DM-7", listOf("DM/rpdmx/7"), PrSession("WSL", "x", null), receiver = false, offer = emptyList(), why = null, last = "No checkout there."), lines[0].triage)
		assertEquals(false, lines[1].roundOpen)
		assertNull(lines[1].triage)
	}

	@Test fun `a triage that cannot be named is not offered, and its line stays`() {
		val target = """{"env":"WSL","name":"x","running":null}"""
		for (triage in listOf("""{"prs":["DM/rpdmx/7"],"target":$target,"offer":[]}""", """{"key":"DM-7","prs":["DM/rpdmx/7"],"target":{"name":"x"},"offer":[]}""")) {
			val lines = parsePrInbox(body(mine = "[${item.replace("\"round_key\"", "\"triage\":$triage,\"round_key\"")}]"))!!.mine.items!!
			assertNull(triage, lines.single().triage)
		}
	}

	@Test fun `a refresh is waited for only until its time is up`() {
		assertEquals(30_000L, refreshWaitLeft(nowMs = 1_000L, askedMs = 1_000L, givesUpMs = 30_000L))
		assertEquals(25_000L, refreshWaitLeft(nowMs = 6_000L, askedMs = 1_000L, givesUpMs = 30_000L))
		assertEquals(0L, refreshWaitLeft(nowMs = 31_000L, askedMs = 1_000L, givesUpMs = 30_000L))
		assertEquals(0L, refreshWaitLeft(nowMs = 3_600_000L, askedMs = 1_000L, givesUpMs = 30_000L))
	}

	@Test fun `a clock set back does not lengthen the wait`() {
		assertEquals(30_000L, refreshWaitLeft(nowMs = 500L, askedMs = 1_000L, givesUpMs = 30_000L))
	}
}
