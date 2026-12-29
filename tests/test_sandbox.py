"""Exercise the host launcher without contacting Docker or the keychain."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import sandbox


class SandboxTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.enterContext(patch.object(sandbox, "ROOT", self.root))
        self.run_command = self.enterContext(patch.object(sandbox, "run"))
        self.output = self.enterContext(patch.object(sandbox, "output"))
        self.output.side_effect = lambda _, command, *args: (
            b"false\n" if command == "settings" else
            b'{"secrets":[],"custom_secrets":[]}' if command == "secret" else
            b'[{"name": "trial-two"}]')

    def test_refuse_forwarded_ssh_agent(self):
        self.output.side_effect = lambda _, command, *args: (
            b"true\n" if command == "settings" else b"{}")
        with patch.object(sys, "argv", ["sandbox.py", "attach", "trial-two"]), \
                self.assertRaisesRegex(SystemExit, "ssh.agentForwardingEnabled"):
            sandbox.main()
        self.run_command.assert_not_called()

    def test_existing_grants_block_exec_but_allow_export(self):
        for grants in (b'{"custom_secrets":[{"scope":"trial"}],"secrets":[]}',
                       b'{"custom_secrets":[],"secrets":[{"scope":"global"}]}'):
            self.output.side_effect = lambda _, command, *args: (
                b"false" if command == "settings" else grants)
            with patch.object(sys, "argv", ["sandbox.py", "exec", "trial", "--", "true"]), \
                    self.assertRaisesRegex(SystemExit, "grants"):
                sandbox.main()
            self.run_command.assert_not_called()
            with patch.object(sys, "argv", ["sandbox.py", "export", "trial"]), \
                    patch.object(sandbox, "export") as export:
                sandbox.main()
                export.assert_called_once_with("trial")

    def test_create(self):
        with patch.object(sys, "argv", ["sandbox.py", "create", "trial"]), patch.object(sandbox, "seed"):
            sandbox.main()
        self.run_command.assert_called_once()
        args = self.run_command.call_args.args
        self.assertEqual(args[1:3], ("env", "create"))
        self.assertIn("--force", args)
        self.assertIn("name=trial", args)

    def test_refuse_existing_guest(self):
        with patch.object(sys, "argv", ["sandbox.py", "create", "trial-two"]), self.assertRaises(SystemExit):
            sandbox.main()
        self.run_command.assert_not_called()

    def test_failed_export_preserves_guest(self):
        state = self.root / ".sandbox/trial-two.json"
        state.parent.mkdir()
        state.write_text('{"agent":"shell","template":"","phase":"ready"}')
        with patch.object(sys, "argv", ["sandbox.py", "remove", "trial-two"]), \
                patch.object(sandbox, "export", side_effect=OSError), self.assertRaises(OSError):
            sandbox.main()
        self.assertTrue(state.exists())
        self.assertFalse(any("rm" in call.args for call in self.run_command.call_args_list))
