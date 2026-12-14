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

    def test_handover_criteria_reach_reviewer_but_verdict_does_not(self):
        install(self.root, "受託案件の予約締切変更")
        goal = self.root / "GOAL.md"
        goal.write_text(goal.read_text(encoding="utf-8").replace("[未定]", "予約締切"), encoding="utf-8")
        original = contract(self.root)
        # Independent review only receives the contract and explicitly shared files.
        self.assertIn("発注者", original["constraints"])
        self.assertIn("保守担当", original["constraints"])
        self.assertIn("未確認", original["constraints"])
        record = self.root / "EVALUATION.md"
        with record.open("a", encoding="utf-8") as log:
            log.write("\nREQ-12 / TC-08 の結果は旧版のため要修正\n")
        self.assertEqual(original, contract(self.root))
        constraints = self.root / "CONSTRAINTS.md"
        with constraints.open("a", encoding="utf-8") as rules:
            rules.write("\n納品範囲は基本設計まで。試験結果は次工程で確認する。\n")
        updated = contract(self.root)
        self.assertIn("基本設計まで", updated["constraints"])
        self.assertNotEqual(original["revision"], updated["revision"])
        self.assertEqual(install(self.root), [])
        self.assertIn("TC-08", record.read_text(encoding="utf-8"))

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
