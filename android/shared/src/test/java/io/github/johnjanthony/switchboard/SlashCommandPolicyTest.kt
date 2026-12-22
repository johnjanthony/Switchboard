package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.Pending
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SlashCommandPolicyTest {
	private val commands = listOf(
		SlashCommand("simplify"),
		SlashCommand("cerebro:resolve-ticket"),
		SlashCommand("cerebro:jira", argumentHint = "<issue-key>"),
		SlashCommand("my-resolve"),
		SlashCommand("cerebro:ship-ticket"),
	)

	private fun names(text: String) = SlashCommandPolicy.matches(text, commands).map { it.name }

	@Test
	fun aBareSlashOffersEverythingByName() {
		assertEquals(listOf("cerebro:jira", "cerebro:resolve-ticket", "cerebro:ship-ticket", "my-resolve", "simplify"), names("/"))
	}

	@Test
	fun aMatchMayBeAnywhereInTheName() {
		assertEquals(listOf("cerebro:resolve-ticket", "cerebro:ship-ticket"), names("/ticket"))
	}

	@Test
	fun namesStartingWithTheTextComeFirstWithOrWithoutTheirPrefix() {
		assertEquals(listOf("cerebro:resolve-ticket", "my-resolve"), names("/RES"))
	}

	@Test
	fun onlyALeadingSlashWithNoWhitespaceOffersAnything() {
		for (text in listOf("", "ticket", "see /ticket", " /ticket", "/ticket now", "/ticket\n")) assertEquals(text, emptyList<String>(), names(text))
	}

	@Test
	fun theCommandBeingGivenArgumentsIsChosen() {
		assertEquals("cerebro:jira", SlashCommandPolicy.chosen("/cerebro:jira DM-1", commands)?.name)
		assertEquals("cerebro:jira", SlashCommandPolicy.chosen(SlashCommandPolicy.fill(commands[2]), commands)?.name)
		assertNull(SlashCommandPolicy.chosen("/cerebro:jira", commands))
		assertNull(SlashCommandPolicy.chosen("/unknown x", commands))
		assertNull(SlashCommandPolicy.chosen("cerebro:jira x", commands))
	}

	@Test
	fun aQuestionOffersItsAskersCommandsAndAnApprovalCardNone() {
		val ask = Pending(sender = "A", requestId = "req-1", questionText = "?", cliSessionId = "S1")
		val two = listOf(ConversationMember("S1", "A"), ConversationMember("S2", "B"))
		assertEquals("S1", SlashCommandPolicy.sessionFor(ask, two))
		assertNull(SlashCommandPolicy.sessionFor(ask.copy(requestId = "apr-1"), two))
		assertNull(SlashCommandPolicy.sessionFor(ask.copy(cliSessionId = null), two))
	}

	@Test
	fun aMessageOffersTheOnlyMembersCommands() {
		assertEquals("S1", SlashCommandPolicy.sessionFor(null, listOf(ConversationMember("S1", "A"))))
		assertNull(SlashCommandPolicy.sessionFor(null, listOf(ConversationMember("S1", "A"), ConversationMember("S2", "B"))))
		assertNull(SlashCommandPolicy.sessionFor(null, emptyList()))
		val dormant = ConversationMember("S2", "B", alive = false)
		assertEquals("S1", SlashCommandPolicy.sessionFor(null, listOf(ConversationMember("S1", "A"), dormant)))
		assertNull(SlashCommandPolicy.sessionFor(null, listOf(dormant)))
	}
}
