"""Build the mini program and cloud references from the roaster's archived source."""
import json
import shutil
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
client = HERE / "miniprogram/lib"
release_dir = HERE / "knowledge/v2.0.1"
text = (release_dir / "rulebook.md").read_text(encoding="utf-8").strip()
words = json.loads((release_dir / "evidence.json").read_text(encoding="utf-8"))
feedback_rules = json.loads((HERE / "knowledge/rules/feedback.json").read_text(encoding="utf-8"))
(client / "selection-data.js").write_text("module.exports = " + json.dumps(words, ensure_ascii=False, indent=2) + "\n", encoding='utf-8')
(client / "brew-knowledge.js").write_text("module.exports = " + json.dumps(text, ensure_ascii=False) + "\n", encoding='utf-8')
(client / "feedback-rules.js").write_text("module.exports = " + json.dumps(feedback_rules, ensure_ascii=False, indent=2) + "\n", encoding='utf-8')
out = HERE / "cloudfunctions/plan/generated"
out.mkdir(parents=True, exist_ok=True)
for name in ("grinders.js", "protocol.js", "skeleton-selection.js", "selection-data.js", "plan-contract.js", "plan-payload.js", "bypass-preference.js", "cup-feedback.js", "feedback-decision.js", "feedback-rules.js", "brew-knowledge.js", "knowledge-edition.js"):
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
    for name in ("README.md", "evidence.json", "rulebook.md"):
        entry = ZipInfo(f"xbloom-skeleton-rules/{name}")
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (release_dir / name).read_bytes(), compress_type=ZIP_DEFLATED)
