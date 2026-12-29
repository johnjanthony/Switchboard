"""scripts/rig/rig.py: what a case reads from a session's transcript."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts" / "rig"))
from rig import answers_in, blocks_of

CALL = {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "sleep 14"}}
RESULT = {"type": "tool_result", "tool_use_id": "toolu_1", "content": "done"}
PROMPT = {"type": "text", "text": "Say FERRY at the end."}

# One turn as Claude Code writes it: the prompt as a string, each request also as the message
# that was sent (a row of its own, which repeats what the conversation's rows hold and adds
# the prompt as a block), the model's call and answer, and a subagent's rows.
ROWS = [
	{"type": "user", "message": {"role": "user", "content": "Say FERRY at the end."}},
	{"type": "api-request-blob", "message": {"role": "user", "content": [PROMPT]}},
	{"type": "assistant", "message": {"role": "assistant", "content": [CALL]}},
	{"type": "api-request-blob", "message": {"role": "assistant", "content": [CALL]}},
	{"type": "user", "message": {"role": "user", "content": [RESULT]}},
	{"type": "api-request-blob", "message": {"role": "user", "content": [RESULT]}},
	{"type": "assistant", "isSidechain": True, "message": {"role": "assistant", "content": [{"type": "text", "text": "a subagent's words"}]}},
	{"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Done. FERRY"}]}},
]


def test_a_block_is_counted_once_though_the_request_repeats_it():
	assert blocks_of(ROWS, "tool_use") == [CALL]
	assert blocks_of(ROWS, "tool_result") == [RESULT]


def test_the_prompt_is_no_answer():
	assert answers_in(ROWS[:6]) == []


def test_answers_are_the_main_loops_own_words():
	assert answers_in(ROWS) == ["Done. FERRY"]
