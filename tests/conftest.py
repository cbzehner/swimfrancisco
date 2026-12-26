from __future__ import annotations

import os

# A push hook names the real repository to everything it starts. Tests build their own.
for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"):
    os.environ.pop(name, None)
