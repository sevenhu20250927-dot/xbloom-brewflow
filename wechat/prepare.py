"""Build the mini program and cloud references from the roaster's archived source."""
import ast
import json
import shutil
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
client = HERE / "miniprogram/lib"
release_dir = HERE / "knowledge/v1.9.9"
source = (release_dir / "skeleton_rules.py").read_text()
tree = ast.parse(source)
lines = source.splitlines()
hints = next(n for n in tree.body if isinstance(n, ast.Assign)
             and isinstance(n.targets[0], ast.Name) and n.targets[0].id == "SKELETON_HINTS")
parts = ["# 尹壹壹 · xBloom 骨架判读器 v1.9.9", (release_dir / "selection.md").read_text().strip(), "## 七套骨架参数", ast.literal_eval(hints.value).removeprefix((release_dir / "selection.md").read_text().strip() + "\n")]
for title, start, end in [
    ("词表与结构常量", "VETO_STRONG =", "def _clamp"),
    ("两轴分诊", "def _clamp", "def grind_window"),
    ("研磨窗口", "def grind_window", "def counterevidence"),
    ("成稿校验", "def counterevidence", "# ============================ 七套骨架参数"),
]:
    a, b = (next(i for i, line in enumerate(lines) if line.startswith(mark)) for mark in (start, end))
    parts.extend(["## " + title, "\n".join(line for line in lines[a:b] if not line.startswith("# ===")).strip()])
text = "\n".join(parts)
(release_dir / "rulebook.md").write_text(text + "\n")
words = {n.targets[0].id: ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign)
         and isinstance(n.targets[0], ast.Name) and n.targets[0].id in
         {"CLEAN_WORDS", "VETO_SOFT", "VETO_STRONG", "HEAVY_FERMENT_MARK", "WASHED_STRUCTURE_KEEP", "WASHED_PROCESS_ALIASES", "SKELETON_SEGMENTS"}}
words["patterns"] = json.loads((release_dir / "evidence.json").read_text())
(client / "selection-data.js").write_text("module.exports = " + json.dumps(words, ensure_ascii=False, indent=2) + "\n")
(client / "brew-knowledge.js").write_text("module.exports = " + json.dumps(text, ensure_ascii=False) + "\n")
out = HERE / "cloudfunctions/plan/generated"
out.mkdir(parents=True, exist_ok=True)
for name in ("grinders.js", "protocol.js", "skeleton-selection.js", "selection-data.js", "plan-contract.js", "plan-payload.js", "bypass-preference.js", "cup-feedback.js", "feedback-decision.js", "brew-knowledge.js", "knowledge-edition.js"):
    shutil.copyfile(client / name, out / name)
coffee = HERE / "cloudfunctions/coffee"
shutil.copyfile(client / "cup-feedback.js", coffee / "cup-feedback.js")
shutil.copyfile(client / "bypass-preference.js", coffee / "bypass-preference.js")
shutil.copyfile(client / "grinders.js", coffee / "grinders.js")
shutil.copyfile(client / "equipment.js", coffee / "equipment.js")
shutil.copyfile(client / "local-store.js", coffee / "domain.js")
shutil.copyfile(client / "archive-safe.js", HERE / "cloudfunctions/privateArchive/archive-safe.js")
# Stale generated files would otherwise be included in the next upload.
for name in ("planner.json", "plan-schema.js"):
    (out / name).unlink(missing_ok=True)

knowledge = HERE / "cloudfunctions/brewKnowledge/generated"
knowledge.mkdir(parents=True, exist_ok=True)
for name in ("brew-knowledge.js", "knowledge-edition.js"):
    shutil.copyfile(client / name, knowledge / name)

# The downloadable edition contains the same source and text used by both planners.
archive_path = release_dir.parent / f"xbloom-skeleton-rules-{release_dir.name}.zip"
with ZipFile(archive_path, "w") as archive:
    for name in ("README.md", "evidence.json", "rulebook.md", "selection.md", "skeleton_rules.py"):
        entry = ZipInfo(f"xbloom-skeleton-rules/{name}")
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (release_dir / name).read_bytes(), compress_type=ZIP_DEFLATED)
