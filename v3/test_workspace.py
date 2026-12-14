import tempfile
import unittest
from pathlib import Path

from goal_workspace import FILES, contract, install


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "新規 案件"

    def test_repair_preserves_goal_and_git(self):
        git = self.root / ".git"
        git.mkdir(parents=True)
        (git / "HEAD").write_text("original")
        install(self.root, "予約の待ち時間を減らす")
        self.assertIn("予約", (self.root / "GOAL.md").read_text(encoding="utf-8"))
        (self.root / "GOAL.md").write_text("edited")
        (self.root / "GEMINI.md").unlink()
        self.assertEqual(install(self.root), ["GEMINI.md"])
        self.assertEqual(install(self.root), [])
        self.assertEqual((self.root / "GOAL.md").read_text(), "edited")
        self.assertEqual((git / "HEAD").read_text(), "original")
        for name in [".claude/CLAUDE.md", "GEMINI.md"]:
            self.assertIn("AGENTS.md", (self.root / name).read_text(encoding="utf-8"))
        self.assertTrue(all((self.root / p).is_file() for p in FILES))

    def test_unfinished_goal_and_revision(self):
        install(self.root)
        with self.assertRaises(ValueError):
            contract(self.root)
        path = self.root / "GOAL.md"
        path.write_text(path.read_text(encoding="utf-8").replace("[未定]", "根拠"), encoding="utf-8")
        rev = contract(self.root)["revision"]
        (self.root / "EVALUATION.md").write_text("test log")
        self.assertEqual(rev, contract(self.root)["revision"])
        (self.root / "CONSTRAINTS.md").write_text("changed")
        self.assertNotEqual(rev, contract(self.root)["revision"])
        path.write_text("incomplete")
        with self.assertRaises(ValueError):
            contract(self.root)

    def test_conflict_before_any_writes(self):
        self.root.mkdir()
        path = self.root / "GEMINI.md"
        path.write_text("custom")
        with self.assertRaises(ValueError):
            install(self.root)
        self.assertEqual(list(self.root.iterdir()), [path])
        path.unlink()
        (self.root / ".claude-state").mkdir()
        with self.assertRaises(ValueError):
            install(self.root)
        self.assertFalse((self.root / "AGENTS.md").exists())

    def test_nested_v2_and_multiline_idea(self):
        self.root.mkdir()
        (self.root / ".claude-state").mkdir()
        with self.assertRaises(ValueError):
            install(self.root / "child")
        self.assertFalse((self.root / "child").exists())
        other = self.root.parent / "other"
        install(other, "相談\n## 現状と目標値")
        self.assertIn("> ## 現状と目標値", (other / "GOAL.md").read_text(encoding="utf-8"))

    def test_symlink(self):
        try:
            self.root.symlink_to(self.root.parent, target_is_directory=True)
        except OSError as exc:
            self.skipTest(str(exc))
        with self.assertRaises(ValueError):
            install(self.root)


if __name__ == "__main__":
    unittest.main()
