package io.github.johnjanthony.switchboard

import io.github.johnjanthony.switchboard.network.ConversationMember
import io.github.johnjanthony.switchboard.network.Pending

/** One entry of session_commands/<sid>: a command the session's agent can run. */
data class SlashCommand(
	val name: String,
	val description: String = "",
	val argumentHint: String? = null,
)

/** Pure rules for offering slash commands in the reply and message boxes. */
object SlashCommandPolicy {
	/** Card ids server/approvals.py mints; free text on such a card denies the call. */
	private const val APPROVAL_PREFIX = "apr-"

	/**
	 * The commands to offer for [text]: a leading slash and no whitespace yet, so a
	 * path with arguments or a slash later in a sentence offers nothing. A match is
	 * a case-insensitive substring of the name; names that start with the text, with
	 * or without their plugin prefix, come first.
	 */
	fun matches(text: String, commands: List<SlashCommand>): List<SlashCommand> {
		if (!text.startsWith("/") || text.any { it.isWhitespace() }) return emptyList()
		val query = text.drop(1).lowercase()
		return commands
			.filter { it.name.lowercase().contains(query) }
			.sortedWith(compareByDescending<SlashCommand> { startsWith(it, query) }.thenBy { it.name.lowercase() })
	}

	/** The command [text] already names in full, once its arguments are being typed. */
	fun chosen(text: String, commands: List<SlashCommand>): SlashCommand? {
		if (!text.startsWith("/")) return null
		val end = text.indexOfFirst { it.isWhitespace() }
		if (end < 0) return null
		val name = text.substring(1, end)
		return commands.firstOrNull { it.name.equals(name, ignoreCase = true) }
	}

	/** The box's text after picking [command], ready for arguments. */
	fun fill(command: SlashCommand): String = "/${command.name} "

	/**
	 * Whose commands to offer: the session that asked [pending], or with no question
	 * selected the conversation's only live member. A message to several members has no one
	 * list, and an approval card takes no command.
	 */
	fun sessionFor(pending: Pending?, members: List<ConversationMember>): String? = when {
		pending == null -> members.singleOrNull { it.alive }?.cliSessionId?.ifBlank { null }
		pending.requestId.startsWith(APPROVAL_PREFIX) -> null
		else -> pending.cliSessionId
	}

	private fun startsWith(command: SlashCommand, query: String): Boolean {
		val name = command.name.lowercase()
		return name.startsWith(query) || name.substringAfter(':').startsWith(query)
	}
}
