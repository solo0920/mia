#!/usr/bin/env python3
"""MIA Training Worker CLI.

Examples:
  scripts/datasets/run_training_worker.py --api-url http://127.0.0.1:8787 \
    --worker-id x570-worker --runtime docker --image-digest sha256:<digest> --once
  scripts/datasets/run_training_worker.py --store var/mia-data/ai-platform/control-plane.sqlite3 \
    --worker-id test-worker --runtime local --once
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.ai_platform.worker import main

if __name__ == "__main__":
    raise SystemExit(main())
