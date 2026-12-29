"""scripts/rig/fakedb.py against the client it stands in for, and what the server relies on."""
import inspect
import sys
import time
from pathlib import Path

import pytest
from firebase_admin import db

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts" / "rig"))
import fakedb


@pytest.fixture(autouse=True)
def empty():
	fakedb.load(None)


def _wait(check):
	end = time.time() + 5
	while not check() and time.time() < end:
		time.sleep(0.01)
	return check()


@pytest.mark.parametrize("call", [
	lambda r: r.set(None),
	lambda r: r.push(None),
	lambda r: r.update({}),
	lambda r: r.update(None),
	lambda r: r.update({None: 1}),
	lambda r: r.child(""),
	lambda r: r.child("/b"),
	lambda r: r.child("a.b"),
	lambda r: r.transaction("no function"),
])
def test_it_refuses_what_the_real_client_refuses(call):
	# With no client at all, a call the real one lets through would fail with an AttributeError.
	for ref in (db.Reference(client=None, path="a"), fakedb.reference("a")):
		with pytest.raises(ValueError):
			call(ref)


@pytest.mark.parametrize("path", ["a.b", "a[0]", "a#b", "a$b", "a?b", None])
def test_it_refuses_the_same_paths(path):
	with pytest.raises(ValueError):
		db.Reference(client=None, path=path)
	with pytest.raises(ValueError):
		fakedb.reference(path)


@pytest.mark.parametrize("name", ["get", "set", "update", "push", "delete", "child", "transaction", "listen"])
def test_its_calls_take_the_same_arguments(name):
	real, fake = (inspect.signature(getattr(c, name)).parameters for c in (db.Reference, fakedb.Reference))
	assert [(p.name, p.default) for p in real.values()] == [(p.name, p.default) for p in fake.values()]


def test_an_unknown_call_raises():
	with pytest.raises(NotImplementedError):
		fakedb.reference("a").order_by_key()


def test_what_is_empty_is_not_there():
	ref = fakedb.reference("a/b")
	ref.set({"x": 1, "none": None, "list": [], "object": {"deep": {}}})
	assert ref.get() == {"x": 1}
	fakedb.reference("a/b/x").delete()
	assert fakedb.reference("/").get() is None


@pytest.mark.parametrize("value", [{"a.b": 1}, {"deep": {"a/b": 1}}, {"a\n": 1}, float("nan"), {"n": float("inf")}])
def test_the_database_refuses_such_a_value(value):
	with pytest.raises(ValueError):
		fakedb.reference("x").set(value)


def test_an_update_is_all_or_nothing():
	with pytest.raises(ValueError):
		fakedb.reference("/").update({"a": 1, "b": {"no.key": 1}})
	assert fakedb.reference("/").get() is None


def test_server_values():
	fakedb.reference("n").set({".sv": {"increment": 2}})
	fakedb.reference("/").update({"n": {".sv": {"increment": -1}}, "at": {".sv": "timestamp"}})
	assert fakedb.reference("n").get() == 1
	assert abs(fakedb.reference("at").get() - time.time() * 1000) < 5000


def test_pushes_keep_their_order_and_shallow_names_the_children():
	keys = [fakedb.reference("list").push({"n": n}).key for n in range(20)]
	assert keys == sorted(keys)
	assert fakedb.reference("list").get(shallow=True) == dict.fromkeys(keys, True)


def test_a_transaction_that_raises_changes_nothing():
	ref = fakedb.reference("token")
	ref.set("new")
	with pytest.raises(KeyError):
		ref.transaction(lambda current: {}[current])
	assert ref.get() == "new"
	assert ref.transaction(lambda current: "") == "" and ref.get() == ""


def test_a_listener_hears_what_was_there_and_then_each_write_in_order():
	fakedb.reference("cmds/a").set({"n": 1})
	heard = []
	listener = fakedb.reference("cmds").listen(lambda e: heard.append((e.event_type, e.path, e.data)))
	fakedb.reference("cmds/b").set({"n": 2})
	fakedb.reference("cmds").update({"b/n": 3})
	fakedb.reference("cmds/a").delete()
	fakedb.reference("elsewhere").set(1)
	assert _wait(lambda: len(heard) == 4)
	assert heard == [
		("put", "/", {"a": {"n": 1}}), ("put", "/b", {"n": 2}), ("patch", "/", {"b/n": 3}), ("put", "/a", None),
	]
	listener.close()
	assert _wait(lambda: not listener._thread.is_alive())
	fakedb.reference("cmds/c").set(1)
	assert len(heard) == 4


def test_a_listener_hears_that_its_parent_went():
	fakedb.reference("a/b").set(1)
	heard = []
	fakedb.reference("a/b").listen(lambda e: heard.append((e.path, e.data)))
	fakedb.reference("a").delete()
	assert _wait(lambda: len(heard) == 2) and heard[-1] == ("/", None)


def test_it_is_all_there_after_a_restart(tmp_path):
	fakedb.load(str(tmp_path / "db.json"))
	fakedb.reference("a/b").set({"ü": 1})
	fakedb.load(str(tmp_path / "db.json"))
	assert fakedb.reference("a").get() == {"b": {"ü": 1}}
