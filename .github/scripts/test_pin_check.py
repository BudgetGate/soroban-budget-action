"""Run with: python3 -m unittest discover .github/scripts

Runs pin_check.sh against a small copy of the pinned files and a fake GitHub API on disk
(file:// URLs), so no test calls the network.
"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "pin_check.sh"

README = """# Usage
      - uses: BudgetGate/soroban-budget-action@v0.2.4
        with:
          binary-version: 0.2.8
"""
EXAMPLE = """steps:
  - uses: BudgetGate/soroban-budget-action@v0.2.4
    with:
      binary-version: '0.2.8'
"""
ACTION = """inputs:
  binary-version:
    description: 'Core release, e.g. 0.2.8. Defaults to the tested 0.2.8.'
    required: false
    default: '0.2.8'
  execute:
    description: 'Not a pin: needs core 0.2.6 or later'
"""


class PinCheck(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "repo"
        self.api = Path(self.tmp.name) / "api"
        (self.root / "examples").mkdir(parents=True)
        (self.root / "README.md").write_text(README)
        (self.root / "examples" / "rust-project.yml").write_text(EXAMPLE)
        (self.root / "action.yml").write_text(ACTION)
        self.release("v0.2.8")
        self.tags("v0.2.3", "v0.2.4", "v0.2.10-rc1", "latest")

    def tearDown(self):
        self.tmp.cleanup()

    def release(self, tag, repo="BudgetGate/soroban-budget-core"):
        path = self.api / "repos" / repo / "releases" / "latest"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"tag_name": tag, "name": f"Release {tag}"}))

    def tags(self, *names, repo="BudgetGate/soroban-budget-action"):
        # curl drops the ?per_page=100 query of a file:// URL.
        path = self.api / "repos" / repo / "tags"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps([{"name": n} for n in names]))

    def run_check(self, **env):
        full = {"PATH": os.environ["PATH"], "PIN_CHECK_API": self.api.as_uri(), **env}
        return subprocess.run(["bash", str(SCRIPT)], cwd=self.root, env=full, capture_output=True, text=True)

    def test_current_pins_pass(self):
        result = self.run_check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # README 2, example 2, action.yml 3 (example, tested, default); "core 0.2.6 or later" is not one.
        self.assertIn("All 7 pins are current.", result.stdout)

    def test_newer_core_release_names_file_and_line_of_each_stale_pin(self):
        self.release("v0.2.9")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("::error file=README.md,line=4::README.md:4 pins core 0.2.8, but the latest is 0.2.9.", result.stdout)
        self.assertIn("::error file=examples/rust-project.yml,line=4::", result.stdout)
        self.assertIn("::error file=action.yml,line=5::action.yml:5 pins core 0.2.8", result.stdout)
        self.assertIn("5 of 7 pins are behind the latest release.", result.stdout)

    def test_stale_action_pin_compared_with_newest_tag_by_version(self):
        (self.root / "README.md").write_text(README.replace("@v0.2.4", "@v0.2.3"))
        self.tags("v0.2.10", "v0.2.9", "v0.2.4")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("README.md:2 pins the Action at v0.2.3, but the latest is 0.2.10.", result.stdout)

    def test_unreachable_api_is_an_api_error_not_a_stale_pin(self):
        result = self.run_check(PIN_CHECK_CORE_REPO="BudgetGate/no-such-repo")
        self.assertEqual(result.returncode, 2)
        self.assertIn("::error::API error: could not read the latest release of BudgetGate/no-such-repo", result.stdout)
        self.assertNotIn("pins core", result.stdout)

    def test_release_without_version_tag_is_an_api_error(self):
        self.release("nightly")
        result = self.run_check()
        self.assertEqual(result.returncode, 2)
        self.assertIn("has no vX.Y.Z tag_name", result.stdout)

    def test_no_pins_found_fails(self):
        for f in ("README.md", "examples/rust-project.yml", "action.yml"):
            (self.root / f).write_text("nothing here\n")
        result = self.run_check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("No pins found", result.stdout)

    def test_never_sends_a_token(self):
        self.assertNotIn("Authorization", SCRIPT.read_text())
        self.assertNotIn("GITHUB_TOKEN", SCRIPT.read_text().split("set -euo pipefail")[1])


if __name__ == "__main__":
    unittest.main()
