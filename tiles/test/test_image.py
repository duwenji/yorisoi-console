"""The batch's image has every module the batch's scripts import (tiles/Dockerfile)."""

import ast
import re
from pathlib import Path

TILES = Path(__file__).parents[1]
# The scripts build.sh runs in the image.
SCRIPTS = ["make_tiles.py", "municipality_points.py", "publish.py", "ledger_candidates.py"]


def local_imports(path: Path, seen: set[str]) -> set[str]:
    """The modules of this folder that [path] imports, and theirs."""
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and node.module else []
        for name in names:
            module = TILES / f"{name.split('.')[0]}.py"
            if module.is_file() and module.name not in seen:
                seen.add(module.name)
                local_imports(module, seen)
    return seen


def test_the_image_copies_every_module_the_batch_imports():
    copied = {w for line in re.findall(r"^COPY (.+)$", (TILES / "Dockerfile").read_text(encoding="utf-8"), re.M) for w in line.split()}
    needed = set(SCRIPTS)
    for script in SCRIPTS:
        local_imports(TILES / script, needed)
    assert needed - copied == set()
