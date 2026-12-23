"""The PR bridge (bridge/*.js) runs cerebro's own list code. Running its suite
from pytest means a cerebro change that breaks the bridge fails here first.
Skipped where Node or the bridge's one dependency is not installed."""

import shutil
import subprocess
from pathlib import Path

import pytest

BRIDGE = Path(__file__).resolve().parents[1] / "bridge"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(
	NODE is None or not (BRIDGE / "node_modules" / "esbuild").is_dir(),
	reason="node or bridge/node_modules missing (npm ci in bridge/)",
)


def test_the_bridge_tests_pass():
	result = subprocess.run(
		[NODE, "--test"], cwd=BRIDGE,
		capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
	)
	assert result.returncode == 0, result.stdout + result.stderr
