#!/usr/bin/env bash
# The whole pytest suite in parallel parts, about three quarters of a minute.
# More parts make tests with short real waits fail.
cd "$(dirname "$0")/.." || exit 2
python=.venv/Scripts/python.exe
[ -x "$python" ] || python=.venv/bin/python
work=$(mktemp -d)
# A path the Windows Python understands too.
native=$(cygpath -m "$work" 2>/dev/null || echo "$work")

# These start other programs or wait in real time, so each gets a part of its own.
alone="tests/test_mod_plugin.py tests/test_bridge.py tests/test_boot.py"
halved=tests/test_permission_request_script.py
for file in $alone; do echo "$file" > "$work/part-$(basename "$file" .py)"; done
"$python" -m pytest "$halved" --collect-only -q 2>/dev/null | tr -d '\r' | grep "::" | awk -v to="$work/part-halved" '{print > (to NR % 2)}'
# One that cannot be read is run whole, to fail there.
ls "$work"/part-halved* > /dev/null 2>&1 || echo "$halved" > "$work/part-halved"
ls tests/test_*.py | grep -vxF "$(printf '%s\n' $alone $halved)" | awk -v to="$work/part-" '{print > (to NR % 6)}'

for part in "$work"/part-*; do
	name=$(basename "$part")
	(
		mapfile -t tests < "$part"
		"$python" -m pytest "${tests[@]}" -q --basetemp "$native/tmp-$name" > "$work/out-$name" 2>&1
		echo $? > "$work/exit-$name"
	) &
done
wait

grep -h "^FAILED\|^ERROR" "$work"/out-*
passed=$(cat "$work"/out-* | grep -o '[0-9]* passed' | awk '{sum += $1} END {print sum + 0}')
# Each part has to have ended, and well.
if [ "$(ls "$work"/part-* | wc -l)" = "$(cat "$work"/exit-* | grep -cx 0)" ]; then
	echo "$passed passed"
	rm -rf "$work"
else
	echo "$passed passed, and not all did: see out-* in $work"
	exit 1
fi
