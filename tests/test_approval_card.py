"""The approval card (server/approval_card.py): its title and text, the reply
mapping, and the input digest."""

import pytest

from server.approval_card import (
	APPROVAL_SUGGESTIONS, DEFAULT_DENY_MESSAGE, _code_span, decide_reply, hook_output, input_digest, render_card,
	render_spoken,
)


def test_digest_ignores_key_order_and_keeps_unicode():
	a = input_digest({"command": "echo h\u00e9llo", "description": "d"})
	b = input_digest({"description": "d", "command": "echo h\u00e9llo"})
	assert a == b
	assert a != input_digest({"command": "echo hello", "description": "d"})


@pytest.mark.parametrize("reply", ["Allow", "allow", " yes ", "Y", "approve", "Approved", "ok", "OKAY", "Yes.", "Yes !"])
def test_allow_replies(reply):
	assert decide_reply(reply) == {"behavior": "allow"}


@pytest.mark.parametrize("reply", ["Deny", "no", "N", "", "   "])
def test_deny_replies_use_the_default_message(reply):
	assert decide_reply(reply) == {"behavior": "deny", "message": DEFAULT_DENY_MESSAGE}


def test_free_text_denies_with_johns_words():
	assert decide_reply("  use the staging bucket instead ") == {
		"behavior": "deny", "message": "use the staging bucket instead",
	}


def test_hook_output_shape():
	assert hook_output({"behavior": "allow"}) == {
		"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}},
	}


def test_suggestions_and_default_message():
	assert APPROVAL_SUGGESTIONS == ["Allow", "Deny"]
	assert DEFAULT_DENY_MESSAGE == "John denied this from his phone."


def test_bash_card():
	title, text = render_card("Bash", {"command": "echo hi > x.txt", "description": "Write a marker"}, in_subagent=False)
	assert title == "Approve Bash?"
	assert text.split("\n")[0] == "Approve Bash: echo hi > x.txt"
	assert "```sh\necho hi > x.txt\n```" in text
	assert "\n\nWrite a marker\n\n" in text
	assert text.endswith("Reply Allow or Deny, or tell Claude what to do instead.")


def test_bash_summary_takes_the_first_line_and_cuts_it():
	_, text = render_card("Bash", {"command": "x" * 100 + "\nsecond line"}, in_subagent=False)
	assert text.split("\n")[0] == "Approve Bash: " + "x" * 77 + "..."


def test_subagent_marker():
	_, text = render_card("Bash", {"command": "ls"}, in_subagent=True)
	assert text.split("\n")[0] == "Approve Bash in a subagent: ls"


def test_write_card_shows_twenty_lines_and_counts_the_rest():
	content = "\n".join(f"line {i}" for i in range(25))
	_, text = render_card("Write", {"file_path": "C:/w/a.txt", "content": content}, in_subagent=False)
	assert text.split("\n")[0] == "Approve Write: C:/w/a.txt"
	assert "25 lines:" in text
	assert "line 19" in text
	assert "line 20" not in text
	assert "(5 more lines)" in text


def test_write_card_shows_the_path_in_a_code_span():
	_, text = render_card("Write", {"file_path": "C:/Work/s/server/__init__.py", "content": "x"}, in_subagent=False)
	assert "Path: `C:/Work/s/server/__init__.py`\n\n1 line:" in text


def test_write_card_counts_one_line_and_one_more_line():
	_, text = render_card("Write", {"file_path": "a", "content": "x"}, in_subagent=False)
	assert "1 line:" in text
	assert "more line" not in text
	content = "\n".join(f"line {i}" for i in range(21))
	_, text = render_card("Write", {"file_path": "a", "content": content}, in_subagent=False)
	assert "(1 more line)" in text


def test_edit_card_shows_the_path_in_a_code_span():
	_, text = render_card(
		"Edit", {"file_path": "C:\\Work\\proj\\_build\\x.py", "old_string": "a", "new_string": "b"}, in_subagent=False,
	)
	assert "Path: `C:\\Work\\proj\\_build\\x.py`\n\nReplace:" in text


def test_long_edit_old_string_is_cut():
	_, text = render_card("Edit", {"file_path": "a", "old_string": "z" * 2000, "new_string": "b"}, in_subagent=False)
	assert "\n... (500 more characters)" in text


def test_code_span_outlasts_a_backtick_in_the_text():
	assert _code_span("a`b") == "``a`b``"
	assert _code_span("plain") == "`plain`"
	assert _code_span("`edge") == "`` `edge ``"


def test_edit_card():
	_, text = render_card(
		"Edit", {"file_path": "C:/w/a.py", "old_string": "a = 1", "new_string": "a = 2"}, in_subagent=False,
	)
	assert text.split("\n")[0] == "Approve Edit: C:/w/a.py"
	assert "Replace:\n\n```\na = 1\n```\n\nWith:\n\n```\na = 2\n```" in text


def test_other_tools_show_their_input_as_json():
	_, text = render_card("mcp__atlassian__createJiraIssue", {"summary": "s"}, in_subagent=False)
	assert text.split("\n")[0] == "Approve mcp__atlassian__createJiraIssue"
	assert '```json\n{\n  "summary": "s"\n}\n```' in text


def test_long_input_is_cut():
	_, text = render_card("Bash", {"command": "y" * 2000}, in_subagent=False)
	assert "\n... (500 more characters)" in text


def test_fence_outlasts_backticks_in_the_content():
	_, text = render_card("Bash", {"command": "echo ```x```"}, in_subagent=False)
	assert "````sh\necho ```x```\n````" in text


@pytest.mark.parametrize("reply", ["Allow.", "go ahead", "Yes, allow it.", "allow it", "Yes, go ahead!", "approve it", "Yes, approve it", "Go  ahead.", "O.K."])
def test_spoken_yes_allows(reply):
	assert decide_reply(reply) == {"behavior": "allow"}


@pytest.mark.parametrize("reply", [
	"don't allow", "I'd allow it if the tests pass", "yes but not that folder", "aloud", "", "   ", "yes, no", "allow?", "go",
	"yes allow it but only once", "[Dictated in the car.] Allow",
])
def test_anything_else_denies(reply):
	assert decide_reply(reply)["behavior"] == "deny"


def test_spoken_bash():
	text = render_spoken("Bash", {"command": "rm -rf build", "description": "Delete the old build folder"}, in_subagent=False)
	assert text == "Wants to run a command: Delete the old build folder. The command is: rm -rf build. Say allow or deny."


def test_spoken_powershell_is_a_command_too():
	text = render_spoken("PowerShell", {"command": "Get-Item x", "description": "Look at x."}, in_subagent=False)
	assert text == "Wants to run a command: Look at x. The command is: Get-Item x. Say allow or deny."


def test_spoken_bash_without_a_description_says_so():
	assert "It gave no description." in render_spoken("Bash", {"command": "ls"}, in_subagent=False)


def test_spoken_long_description_is_cut_at_a_word():
	text = render_spoken("Bash", {"command": "ls", "description": "word " * 60}, in_subagent=False)
	assert text.startswith("Wants to run a command: " + "word " * 30 + "and more. The command is: ls.")


def test_spoken_says_how_many_lines_were_not_read():
	command = "\n".join(["echo " + "a" * 95] * 17)   # three whole lines fit in 300 characters
	text = render_spoken("Bash", {"command": command}, in_subagent=False)
	assert text.count("echo ") == 3
	assert "There are 14 more lines that were not read." in text and len(text) <= 700


def test_spoken_says_one_line_was_not_read():
	text = render_spoken("Bash", {"command": "ls\n" + "a" * 299}, in_subagent=False)
	assert "The command is: ls. There is 1 more line that was not read." in text


def test_spoken_says_when_one_long_line_was_cut():
	text = render_spoken("Bash", {"command": "echo " + "a" * 400}, in_subagent=False)
	assert "The rest of the command was not read." in text and "more line" not in text
	assert text.count("a" * 295) == 1 and "a" * 296 not in text


def test_spoken_long_first_line_also_counts_the_lines_after_it():
	text = render_spoken("Bash", {"command": "a" * 400 + "\nrm x\nrm y"}, in_subagent=False)
	assert "The rest of the command was not read. There are 2 more lines that were not read." in text


def test_spoken_empty_command_says_so():
	assert "The command is empty." in render_spoken("Bash", {}, in_subagent=False)


def test_spoken_file_tools_say_the_content_was_not_read():
	assert render_spoken("Write", {"file_path": "C:/w/a.txt", "content": "x\ny"}, in_subagent=False) == "Wants to write C:/w/a.txt. The new content, 2 lines, was not read. Say allow or deny."
	assert "The change itself was not read." in render_spoken("Edit", {"file_path": "C:/w/a.txt", "old_string": "a", "new_string": "b"}, in_subagent=False)


def test_spoken_long_path_says_the_rest_was_not_read():
	text = render_spoken("Write", {"file_path": "p" * 400, "content": ""}, in_subagent=False)
	assert "p" * 300 in text and "p" * 301 not in text and "The rest of the path was not read." in text and len(text) <= 700


def test_spoken_other_tools_say_their_input_was_not_read():
	assert render_spoken("mcp__x__y", {"q": 1}, in_subagent=False) == "Wants to use mcp__x__y. Its input was not read. Say allow or deny."


def test_spoken_reads_an_address_and_says_the_rest_was_not_read():
	text = render_spoken("WebFetch", {"url": "https://example.com/a", "prompt": "Summarize"}, in_subagent=False)
	assert text == "Wants to use WebFetch on https://example.com/a. The rest of its input was not read. Say allow or deny."
	assert render_spoken("WebFetch", {"url": "https://example.com/a"}, in_subagent=False) == "Wants to use WebFetch on https://example.com/a. Say allow or deny."


def test_spoken_marks_a_subagent():
	assert render_spoken("Bash", {"command": "ls"}, in_subagent=True).startswith("A subagent wants to run a command")


def test_spoken_says_what_else_a_command_asks_for():
	def rest(**more):
		return render_spoken("Bash", {"command": "ls", **more}, in_subagent=False).split("The command is: ls. ")[1]
	assert rest(timeout=5000, run_in_background=False, dangerouslyDisableSandbox=False) == "Say allow or deny."
	assert rest(dangerouslyDisableSandbox=True) == "It asks to run outside the sandbox. Say allow or deny."
	assert rest(run_in_background=True) == "It keeps running in the background. Say allow or deny."
	assert rest(something_new="x") == "The rest of its input was not read. Say allow or deny."
