package io.github.johnjanthony.switchboard.reply

import io.github.johnjanthony.switchboard.fcm.PushMessage
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

private const val HOUR = 60 * 60 * 1000L

class OpenQuestionsTest {
	@get:Rule val folder = TemporaryFolder()
	private var now = 1_000_000L

	private fun questions() = OpenQuestions(File(folder.root, "questions.json"), now = { now }, log = {})

	private fun question(id: String) = PushMessage(
		"c1", id, type = "question", sender = "Claude Win", conversationTitle = "The car", title = "Question from Claude Win", body = "Deploy?",
		format = "markdown", cut = true, spoken = "Wants to deploy.", suggestions = listOf("Yes", "No, \"later\""), requestId = "ab12", sessionId = "sid-1",
	)

	@Test fun `questions are kept whole and oldest first, also by the next process`() {
		questions().add(question("-O1"))
		now += HOUR
		val bare = PushMessage("c2", "-O2", type = "question", requestId = "cd34")
		questions().add(bare)
		assertEquals(listOf(question("-O1"), bare), questions().all())
	}

	@Test fun `one that has ended is gone`() {
		val questions = questions()
		questions.add(question("-O1"))
		questions.add(question("-O2"))
		questions.remove("-O1")
		assertEquals(listOf("-O2"), questions.all().map { it.messageId })
	}

	@Test fun `one that comes twice is kept once`() {
		val questions = questions()
		questions.add(question("-O1"))
		questions.add(question("-O1"))
		assertEquals(1, questions.all().size)
	}

	@Test fun `only a question that can be answered is kept`() {
		val questions = questions()
		questions.add(PushMessage("c1", "-O1", type = "notify", requestId = "ab12"))
		questions.add(PushMessage("c1", "-O2", type = "question"))
		assertEquals(emptyList<PushMessage>(), questions.all())
	}

	@Test fun `after 72 hours the server has let it go`() {
		questions().add(question("-O1"))
		now += 72 * HOUR
		assertEquals(1, questions().all().size)
		now += 1
		assertEquals(0, questions().all().size)
	}
}
