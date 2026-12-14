"""Standalone aiDev v3 installer and goal contract. Standard library, Python 3.12+."""
import argparse
import hashlib
import json
from pathlib import Path

VERSION = 3
TEMPLATE = Path(__file__).parent / "template"
FILES = ("AGENTS.md", ".claude/CLAUDE.md", "GEMINI.md", "GOAL.md",
         "CONSTRAINTS.md", "DECISIONS.md", "EVALUATION.md")
MARKER = ".aidev-version"
SECTIONS = ("誰の何を変えるか", "現状と目標値", "合格条件と検証方法",
            "次の観測対象と時期", "対象外")


def _preflight(root):
    if not root.is_absolute():
        root = root.absolute()
    for p in (root, *root.parents, root / ".claude", root / MARKER,
              *(root / f for f in FILES)):
        if p.is_symlink() or p.is_junction():
            raise ValueError(f"リンク先には導入できません: {p}")
    if any((folder / ".claude-state").exists() or (folder / ".claude/hooks/role-boundary-guard.js").exists()
           for folder in (root, *root.parents)):
        raise ValueError("v2 の状態またはフックを検出。別の作業場所を指定してください")
    marker = root / MARKER
    if marker.exists() and marker.read_text(encoding="utf-8").strip() != str(VERSION):
        raise ValueError("非対応のワークスペース版です")
    for name in FILES:
        if (root / name).exists() and not (root / name).is_file():
            raise ValueError(f"通常ファイルではありません: {name}")
    return marker.exists()


def install(directory, idea=""):
    """Preflight collisions, then create missing files only. Never touch Git."""
    root = Path(directory).absolute()
    installed = _preflight(root)
    templates = {n: (TEMPLATE / n).read_text(encoding="utf-8") for n in FILES}
    if idea:
        templates["GOAL.md"] += "\n## 相談の背景\n\n" + "\n".join("> " + line for line in idea.strip().splitlines()) + "\n"
    collisions = [n for n in FILES if (root / n).exists()]
    if not installed and collisions:
        raise ValueError("既存ファイルを保護しました: " + ", ".join(collisions))
    created = []
    root.mkdir(parents=True, exist_ok=True)
    (root / ".claude").mkdir(exist_ok=True)
    # Marker first so an interrupted install can be resumed without clobbering edits.
    for name, body in {MARKER: f"{VERSION}\n", **templates}.items():
        p = root / name
        if not p.exists():
            with p.open("x", encoding="utf-8", newline="\n") as f:
                f.write(body)
            created.append(name)
    return created


def contract(directory):
    """Read a complete proposal. Readiness does not mean human approval."""
    root = Path(directory).absolute()
    if not _preflight(root) or any(not (root / n).is_file() for n in FILES):
        raise ValueError("v3 未導入、または構成ファイル不足です")
    docs = {n: (root / n).read_text(encoding="utf-8").strip()
            for n in ("GOAL.md", "CONSTRAINTS.md", "AGENTS.md")}
    if not all(docs.values()):
        raise ValueError("空の共通文書があります")
    fields = {}
    for part in ("\n" + docs["GOAL.md"]).split("\n## ")[1:]:
        title, _, body = part.partition("\n")
        if title.strip() in fields:
            raise ValueError(f"見出しが重複しています: {title}")
        fields[title.strip()] = body.strip()
    missing = [key for key in SECTIONS if not fields.get(key) or "[未定]" in fields[key]]
    if missing:
        raise ValueError("ブレストで具体化してください: " + "、".join(missing))
    digest = hashlib.sha256(json.dumps(docs, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    return {"version": VERSION, "revision": digest, "goal": docs["GOAL.md"],
            "constraints": docs["CONSTRAINTS.md"], "observation": fields[SECTIONS[3]]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["init", "check"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--idea", default="")
    args = parser.parse_args()
    try:
        result = install(args.directory, args.idea) if args.action == "init" else contract(args.directory)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
